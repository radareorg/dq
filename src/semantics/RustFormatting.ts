import { snapshotBefore } from "../passes/DefinitionState.ts";
import { CallExpr, ConstExpr, type ExprNode } from "../ast/HighLevelAST.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  type IRInstruction,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { CallSiteAnalyzerContext } from "../analysis/CallSiteAnalyzer.ts";
import { rustSymbolName } from "./RustTypes.ts";
import { snapshotWords } from "../passes/DefinitionState.ts";

function integer(expr?: IRExpression | null): number | undefined {
  if (!(expr instanceof ConstantExpression)) return undefined;
  const value = Number(expr.constant.value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function utf8(bytes: readonly number[]): string | undefined {
  try {
    return decodeURIComponent(
      bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""),
    );
  } catch {
    return undefined;
  }
}

function escapeBraces(value: string): string {
  return value.replace(/[{}]/g, (c) => c + c);
}

export interface RustFormatTemplate {
  pieces: string[];
  indices: number[];
}

/** Decode only default placeholders in the compact fmt::Arguments layout. */
export function decodeRustFormatTemplate(
  bytes: readonly number[],
): RustFormatTemplate | undefined {
  const pieces = [""];
  const indices: number[] = [];
  let nextIndex = 0;
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 0) return { pieces, indices };
    if (tag === 0xc0 || tag === 0xc8) {
      if (indices.length >= 32 || tag === 0xc8 && at + 2 > bytes.length) {
        return undefined;
      }
      const index = tag === 0xc8 ? bytes[at++] | bytes[at++] << 8 : nextIndex;
      if (index >= 32) return undefined;
      indices.push(index);
      nextIndex = index + 1;
      pieces.push("");
      continue;
    }
    let length = tag;
    if (tag === 0x80) {
      if (at + 2 > bytes.length) return undefined;
      length = bytes[at++] | bytes[at++] << 8;
    } else if (tag >= 0x80) return undefined;
    if (at + length > bytes.length) return undefined;
    const text = utf8(bytes.slice(at, at + length));
    if (text === undefined) return undefined;
    pieces[pieces.length - 1] += text;
    at += length;
  }
  return undefined;
}

/** Recover the modern two-word Rust printing ABI from callsite value facts. */
export function recoverRustPrint(
  ctx: CallSiteAnalyzerContext,
  inst: IRInstruction,
  target: string,
): CallExpr | undefined {
  const name = rustSymbolName(target);
  if (name !== "std::io::stdio::_print" && name !== "std::io::stdio::_eprint") {
    return undefined;
  }
  const snapshot = snapshotBefore(ctx.argSnapshots, inst);
  if (!snapshot || !ctx.r2?.readBytes) return undefined;
  const arch = ctx.callArgRecovery.archModel();
  if (arch.stackSlotSize() !== 8) return undefined;
  const registers = inst.callStorage?.argumentRegisters ??
    arch.getArgumentRegisters();
  if (registers.length < 2) return undefined;
  const register = (name: string) =>
    snapshot.regs.get(arch.canonicalRegister(name) ?? name);
  const template = integer(register(registers[0]));
  const argumentsWord = register(registers[1]);
  if (template === undefined) return undefined;
  const read = (address: number, count: number): number[] | undefined => {
    if (
      !Number.isSafeInteger(address) || address < 0 || count < 0 || count > 4096
    ) return undefined;
    if (count === 0) return [];
    const bytes = ctx.r2!.readBytes!(address, count);
    return bytes?.length === count &&
        bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
      ? bytes
      : undefined;
  };
  const range: [number, number] = [inst.addr, inst.endAddr];
  let format: string;
  const args: ExprNode[] = [];
  const tagged = integer(argumentsWord);
  if (tagged !== undefined && tagged % 2 === 1) {
    const bytes = read(template, Math.floor(tagged / 2));
    const text = bytes && utf8(bytes);
    if (text === undefined) return undefined;
    format = escapeBraces(text);
  } else {
    const bytes = read(template, 1024);
    const decoded = bytes && decodeRustFormatTemplate(bytes);
    if (!decoded) return undefined;
    const stackAddress = (
      value?: IRExpression | null,
    ): { base: string; offset: number } | undefined => {
      if (
        value instanceof RegisterExpression &&
        arch.isStackPointer(value.register.name)
      ) return { base: value.register.name, offset: 0 };
      if (
        value instanceof BinaryOpExpression &&
        (value.op === "+" || value.op === "-") &&
        value.right instanceof ConstantExpression
      ) {
        const base = stackAddress(value.left);
        const offset = Number(value.right.constant.value);
        if (base && Number.isSafeInteger(offset)) {
          return {
            base: base.base,
            offset: base.offset + (value.op === "+" ? offset : -offset),
          };
        }
      }
      return undefined;
    };
    const stack = stackAddress(argumentsWord);
    if (!stack) return undefined;
    const sp = stackAddress(register(stack.base));
    if (!sp || sp.base !== stack.base) return undefined;
    const offset = stack.offset - sp.offset;
    const words = snapshotWords(
      snapshot,
      (base) => arch.sameRegister(base, stack.base),
      64,
    );
    const slot = (at: number) => words.get(at);
    const formatter = (
      pointer?: IRExpression | null,
    ): { type: string; spec: string } | undefined => {
      const addr = integer(pointer);
      if (addr === undefined) return undefined;
      const name = rustSymbolName(ctx.r2?.getNameAt?.(addr) ?? "");
      const match =
        /^_?(str|[iu](?:8|16|32|64|size))_as_core::fmt::(Display|Debug|LowerHex|UpperHex|Binary|Octal)_::fmt$/
          .exec(name);
      if (!match) return undefined;
      return {
        type: match[1],
        spec: ({
          Display: "",
          Debug: ":?",
          LowerHex: ":x",
          UpperHex: ":X",
          Binary: ":b",
          Octal: ":o",
        } as Record<string, string>)[match[2]],
      };
    };
    format = escapeBraces(decoded.pieces[0]);
    for (let i = 0; i < decoded.indices.length; i++) {
      const record = offset + decoded.indices[i] * 16;
      const fmt = formatter(slot(record + 8));
      const pointer = stackAddress(slot(record));
      if (!fmt || !pointer || pointer.base !== stack.base) return undefined;
      const valueOffset = pointer.offset - sp.offset;
      let value: ExprNode;
      if (fmt.type === "str") {
        const data = integer(slot(valueOffset));
        const length = integer(slot(valueOffset + 8));
        if (data === undefined || length === undefined) return undefined;
        const bytes = read(data, length);
        const text = bytes && utf8(bytes);
        if (text === undefined) return undefined;
        value = new ConstExpr(range, text, new TypeInfo("&str", 128, true));
      } else {
        ctx.exprMapper.updateContext({ currentInstruction: inst });
        const bits = /\d+$/.exec(fmt.type)?.[0];
        const type = new TypeInfo(
          fmt.type,
          bits
            ? Number(bits)
            : fmt.type === "bool"
            ? 8
            : fmt.type === "char"
            ? 32
            : 64,
        );
        value = ctx.exprMapper.mapExpr(
          new MemoryExpression(
            new IRMemoryRef(
              new IRRegister(stack.base, 64),
              valueOffset,
              undefined,
              1,
              type.size,
              type,
            ),
          ),
        );
      }
      args.push(value);
      format += `{${fmt.spec}}` + escapeBraces(decoded.pieces[i + 1]);
    }
  }
  const newline = format.endsWith("\n");
  if (newline) format = format.slice(0, -1);
  const macro = (name.endsWith("::_eprint") ? "e" : "") +
    (newline ? "println!" : "print!");
  const call = new CallExpr(range, macro, [
    new ConstExpr(range, format),
    ...args,
  ], new TypeInfo("void", 0));
  return call;
}
