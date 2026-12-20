import type { Decompilation } from "../engine/Decompiler.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { visitEntryReads } from "../analysis/EntryRegisters.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  RegisterExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { ConstExpr, ReturnNode } from "../ast/HighLevelAST.ts";
import type { StructLayouts } from "../types/StructLayout.ts";
import type { AnalysisHint } from "../r2/RadareInterface.ts";

/** Gather evidence before constructing any commands. Explicit type tags
 * distinguish a record from an array and a union from overlapping accesses. */
export function recoverAnalysis(
  { ir, ast, r2, snapshots }: Decompilation,
  arch: ArchModel,
  conflict: (reason: string, addr: number) => void,
) {
  const liveAt = new Map<number, ReadonlySet<string>>();
  const registers = new Map<string, string>();
  for (const p of ast.signature.parameters) {
    if (typeof p.storage === "string") registers.set(p.storage, p.type.name);
  }
  for (const arg of ir.args) {
    if (typeof arg.ref === "string") registers.set(arg.ref, arg.type.name);
  }
  for (const { storage, type } of ir.localVarFacts) {
    if (storage.kind === "register" && type) {
      registers.set(storage.register, type.name);
    }
  }
  if (registers.size) {
    visitEntryReads(ir, arch, registers.keys(), (_effect, live, inst) => {
      if (!liveAt.has(inst.addr)) {
        liveAt.set(inst.addr, new Set(live));
      }
    });
  }
  const layouts: StructLayouts = new Map();
  const enums = new Map<string, Record<string, number>>();
  const hints = new Map<number, AnalysisHint>();
  const invalid = new Set<string>();
  const result = ast.body.statements.at(-1);
  const single = ir.basicBlocks.size === 1 &&
    !ir.factNotes.some((note) => note.startsWith("assume "));
  let frame = 0;
  for (const block of ir.basicBlocks.values()) {
    for (const inst of block.instructions) {
      const operands = inst.opex?.operands ?? [];
      const reg = ir.returnRegister;
      if (
        single && inst.isReturn() && reg && result instanceof ReturnNode &&
        result.expr instanceof ConstExpr
      ) {
        const def = snapshots.get(inst.addr)?.regs.get(
          arch.canonicalRegister(reg) ?? reg,
        );
        const value = Number(result.expr.value);
        if (
          def instanceof ConstantExpression && Number.isSafeInteger(value) &&
          value >= 0 && Number(def.constant.value) === value
        ) {
          hints.set(inst.addr, { ret: value });
        }
      }
      if (block.addr === ir.addr && !inst.isReturn()) {
        for (const effect of instructionExprs(inst)) {
          if (
            !(effect instanceof AssignExpression &&
              effect.dst instanceof RegisterExpression &&
              arch.isStackPointer(effect.dst.register.name))
          ) continue;
          const src = effect.src;
          if (
            !(src instanceof BinaryOpExpression &&
              src.left instanceof RegisterExpression &&
              arch.isStackPointer(src.left.register.name) &&
              src.right instanceof ConstantExpression)
          ) {
            continue;
          }
          const bytes = Number(src.right.constant.value);
          if (
            src.op === BinaryOperator.Sub && Number.isSafeInteger(bytes) &&
            bytes > 0 && bytes <= 0x100000 && !inst.isCall()
          ) frame += bytes;
        }
      }
      for (const reg of liveAt.get(inst.addr) ?? []) {
        const tag = /^(struct|union|enum) ([A-Za-z_]\w*)\s*(\*?)$/.exec(
          registers.get(reg) ?? "",
        );
        if (!tag) continue;
        const [, kind, name, pointer] = tag;
        const known = r2.getNamedTypeSizes().has(name) ||
          r2.getTypeAlias?.(name);
        if (
          kind === "enum" && !pointer && inst.opType === "cmp" &&
          operands.length === 2
        ) {
          const [lhs, rhs] = operands;
          if (
            lhs.type !== "reg" || typeof lhs.value !== "string" ||
            !arch.sameRegister(reg, lhs.value) || rhs.type !== "imm" ||
            typeof rhs.value !== "number" || !Number.isSafeInteger(rhs.value) ||
            Math.abs(rhs.value) > 0x7fffffff
          ) continue;
          const existing = r2.getEnumsJson()?.[name];
          if (existing ? !Object.values(existing).includes(rhs.value) : known) {
            conflict("unmatched enum value for " + name, inst.addr);
            continue;
          }
          if (!existing) {
            const members = enums.get(name) ?? {};
            members[name + "_" + String(rhs.value).replace("-", "neg_")] =
              rhs.value;
            enums.set(name, members);
          }
          hints.set(inst.addr, { enum: name, nword: 0 });
        }
        if (
          !pointer || kind === "enum" || known
        ) continue;
        const union = kind === "union";
        for (const op of operands) {
          if (
            op.type !== "mem" || !arch.sameRegister(op.base, reg) ||
            op.index !== undefined || op.segment || op.writeback || !op.rw ||
            inst.opType === "lea"
          ) continue;
          const offset = op.disp ?? 0, size = Number(op.size);
          if (
            !Number.isSafeInteger(offset) || offset < 0 || offset > 65535 ||
            ![1, 2, 4, 8].includes(size) || union && offset !== 0
          ) {
            invalid.add(name);
            continue;
          }
          const fields = layouts.get(name) ?? [];
          if (
            fields.some((f) => f.offset === offset && f.size === size)
          ) continue;
          if (
            fields.some((f) =>
              !!f.union !== union ||
              !union && offset < f.offset + f.size && offset + size > f.offset
            )
          ) invalid.add(name);
          fields.push({
            name: union ? "u" + size * 8 : "field_" + offset,
            type: "uint" + size * 8 + "_t",
            offset,
            size,
            ...(union ? { union: true as const } : {}),
          });
          layouts.set(name, fields);
        }
      }
    }
  }
  for (const [name, fields] of layouts) {
    if (invalid.has(name) || enums.has(name)) {
      conflict("inconsistent layout for " + name, ir.addr);
      enums.delete(name);
      for (const [at, hint] of hints) if (hint.enum === name) hints.delete(at);
      layouts.delete(name);
    } else if (fields.length < 2) {
      layouts.delete(name);
    } else fields.sort((a, b) => a.offset - b.offset);
  }
  if (
    frame && frame === r2.frameSizeAt(ir.addr) &&
    !ir.attributes.interrupt
  ) hints.set(ir.addr, { ...hints.get(ir.addr), stackframe: frame });
  return { layouts, enums, hints, liveAt, arch };
}
