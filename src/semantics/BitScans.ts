import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  collectRegisterReads,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator as Op, UnaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";

// BSR and BSF leave the result undefined for zero. Only lift them if the
// preceding definition sets at least one bit of the actual input.
function nonzero(prev: IRInstruction | undefined, src: IRRegister) {
  if (!prev || prev.unlifted?.length || instructionExprs(prev).length !== 1) {
    return false;
  }
  const a = prev.expr;
  if (
    !(a instanceof AssignExpression && a.dst instanceof RegisterExpression &&
      a.dst.register.name === src.name)
  ) return false;
  const forced = (v: unknown) =>
    v instanceof ConstantExpression &&
    BigInt.asUintN(src.size, exactInteger(v.constant.value) ?? 0n) !== 0n;
  return forced(a.src) ||
    a.src instanceof BinaryOpExpression && a.src.op === "|" &&
      (forced(a.src.left) || forced(a.src.right));
}

// ESIL can read the old scan destination as an internal counter. Only
// reconsider automatically extended inputs or a gap in a guessed ABI list.
function discardScanScratch(
  fn: IRFunction,
  arch: ArchModel,
  index: number,
  declared: number,
) {
  const arg = fn.args.at(-1), ref = arg?.ref;
  if (
    !arg || typeof ref !== "string" || arg.name !== "arg" + fn.args.length ||
    fn.entryBlock.predecessors.size
  ) return;
  const abi = arch.getArgumentRegisters();
  const scan = fn.entryBlock.instructions[index];
  const [dst, src] = scan.operands;
  if (!(dst instanceof IRRegister && src instanceof IRRegister)) return;
  const gap = abi.findIndex((r) => arch.sameRegister(r, ref)) >= fn.args.length;
  if (
    !(gap && arch.registerWriteDefines(dst.name, ref)) &&
    !(fn.args.length > declared && arch.sameRegister(src.name, ref))
  ) return;
  const reads = new Set<string>();
  for (const inst of fn.entryBlock.instructions.slice(0, index + 1)) {
    if (
      inst.isCall() || inst.isJump() || inst.unlifted?.length ||
      instructionHasStateBarrier(inst) || !instructionExprs(inst).length
    ) return;
    collectRegisterReads(inst, reads);
    if (arch.includesRegister([...reads], ref)) return;
    const effect = inst.expr;
    if (
      instructionExprs(inst).length === 1 &&
      effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      arch.registerWriteDefines(effect.dst.register.name, ref)
    ) {
      fn.args.pop();
      fn.localVarFacts = fn.localVarFacts.filter((v) =>
        v.name !== arg.name || v.kind !== "arg"
      );
      return;
    }
  }
}

export function liftBitScans(
  fn: IRFunction,
  arch: ArchModel,
  declared?: number,
) {
  for (const block of fn.basicBlocks.values()) {
    const list = block.instructions;
    for (const [i, inst] of list.entries()) {
      const op = inst.mnemonic;
      if (
        !op || !["rbit", "bsr", "bsf", "tzcnt", "lzcnt"].includes(op) ||
        inst.operandSource !== "opex" ||
        inst.operands.length !== 2 || inst.sourceStatement ||
        inst.conditionalCall || !inst.bytes
      ) continue;
      const [dst, src] = inst.operands;
      if (
        !(dst instanceof IRRegister && src instanceof IRRegister &&
          dst.size === src.size &&
          [32, 64].includes(dst.size) &&
          arch.registerBank(src.name) === "gpr" &&
          arch.registerBank(dst.name) === "gpr")
      ) continue;
      const input = new RegisterExpression(src), width = dst.size;
      const type = integerSemantics(width);
      const constant = (v: number) =>
        new ConstantExpression(new IRConstant(v, width));
      let value;
      if (op === "rbit") {
        if (
          !arch.arm.aarch64 || !inst.unlifted?.includes("GOTO") ||
          !/^[0-9a-f]{8}$/i.test(inst.bytes)
        ) continue;
        const word = parseInt(inst.bytes.match(/../g)!.reverse().join(""), 16);
        if (
          (word >>> 10) !== ((width === 64 ? 0xdac00000 : 0x5ac00000) >>> 10)
        ) continue;
        const prefix = width === 64 ? "x" : "w";
        if (
          dst.name !== prefix + (word & 31) ||
          src.name !== prefix + ((word >>> 5) & 31)
        ) continue;
        value = new UnaryOpExpression(UnaryOperator.BitReverse, input, type);
      } else {
        const prefix = op.endsWith("cnt") ? "f3" : "";
        const opcode = op === "bsr" || op === "lzcnt" ? "bd" : "bc";
        const bytes = new RegExp(
          "^" + prefix + (width === 64 ? "4[89a-f]" : "(?:4[0-7])?") + "0f" +
            opcode + "[c-f][0-9a-f]$",
          "i",
        );
        const next = list[i + 1];
        // Replacing an ESIL loop is safe only when the scan flags are dead.
        if (
          !arch.isRegister("eax") || !bytes.test(inst.bytes) || !next ||
          next.addr !== inst.endAddr ||
          !next.setsFlags || next.unlifted?.length ||
          !/^(?:xor|add|sub|or|and|cmp|test)$/.test(next.mnemonic ?? "")
        ) continue;
        // Cross-check the register-only ModRM form, including REX.R and REX.B.
        const modrm = parseInt(inst.bytes.slice(-2), 16);
        const rex = inst.bytes.length - prefix.length === 8
          ? parseInt(inst.bytes.slice(-8, -6), 16)
          : 0;
        const name = (n: number) =>
          n >= 8
            ? "r" + n + (width === 32 ? "d" : "")
            : (width === 32 ? "e" : "r") +
              ["ax", "cx", "dx", "bx", "sp", "bp", "si", "di"][n];
        if (
          dst.name !== name(((modrm >> 3) & 7) + ((rex & 4) << 1)) ||
          src.name !== name((modrm & 7) + ((rex & 1) << 3))
        ) continue;
        if (
          !prefix &&
          (!nonzero(list[i - 1], src) || list[i - 1].endAddr !== inst.addr)
        ) continue;
        const count = new BinaryOpExpression(
          op === "bsr" || op === "lzcnt" ? Op.Clz : Op.Ctz,
          input,
          constant(width),
          type,
        );
        value = op === "bsr"
          ? new BinaryOpExpression(Op.Xor, count, constant(width - 1), type)
          : count;
      }
      inst.expr = new AssignExpression(new RegisterExpression(dst), value);
      inst.exprs = undefined;
      inst.opcode = IROpcode.Assign;
      inst.unlifted = undefined;
      if (declared !== undefined && block === fn.entryBlock && op !== "rbit") {
        discardScanScratch(fn, arch, i, declared);
      }
    }
  }
}
