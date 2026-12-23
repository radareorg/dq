import { scratchDead } from "../ir/Scratch.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { reciprocalDivisor } from "../ir/Reciprocal.ts";

function immediate(op: IROperand) {
  return op instanceof IRConstant ? Number(op.value) : undefined;
}

// Some hosts supply only decoded operands. Describe only instructions
// with known reads, writes and no implicit inputs.
function decoded(inst: IRInstruction) {
  const [dst, src] = inst.operands;
  if (
    inst.operandSource !== "opex" || !(dst instanceof IRRegister) ||
    dst.size < 32 || inst.operands.length !== 2
  ) return;
  const reads = new Set<string>();
  switch (inst.mnemonic) {
    case "mov":
    case "movsxd":
      if (src instanceof IRRegister) reads.add(src.name);
      else if (!(src instanceof IRConstant)) return;
      break;
    case "lea":
      if (!(src instanceof IRMemoryRef)) return;
      if (src.base) reads.add(src.base.name);
      if (src.index) reads.add(src.index.name);
      break;
    case "shl": {
      const shift = immediate(src);
      if (!shift || shift < 1 || shift >= dst.size) return;
      reads.add(dst.name);
      break;
    }
    default:
      return;
  }
  return { reads, writes: [dst.name] };
}

// The removed subtraction also produced flags. Require a definite flag
// overwrite before control flow or any instruction with implicit inputs.
function flagsDead(list: IRInstruction[]) {
  for (const inst of list) {
    if (!decoded(inst) || inst.unlifted?.length || inst.sourceStatement) {
      return false;
    }
    if (inst.mnemonic === "shl") return true;
  }
  return false;
}

// Signed 32-bit reciprocal division followed by x - q*(1 + scale).
// Use decoded x86 operands before propagation obscures the 32/64-bit views.
export function recoverX86Remainders(
  insts: IRInstruction[],
  arch: ArchModel,
  successors?: ReadonlySet<IRBasicBlock>,
) {
  const pattern = ["movsxd", "imul", "shr", "mov", "sar", "sub", "lea", "sub"];
  for (let i = 0; i + pattern.length <= insts.length; i++) {
    if (insts[i].mnemonic !== pattern[0]) continue;
    const run = insts.slice(i, i + pattern.length);
    if (
      run.some((inst, j) =>
        inst.mnemonic !== pattern[j] || inst.operandSource !== "opex" ||
        inst.operands.length !== (j === 1 ? 3 : 2) || inst.sourceStatement ||
        inst.unlifted?.length ||
        (j > 0 && inst.addr !== run[j - 1].endAddr)
      )
    ) continue;
    const [
      [wide, x],
      mul,
      shift,
      [sign, copy],
      sar,
      [q, correction],
      [scaled, addr],
      [dst, subtract],
    ] = run.map((inst) => inst.operands);
    if (
      !(wide instanceof IRRegister && wide.size === 64 &&
        x instanceof IRRegister && x.size === 32 &&
        sign instanceof IRRegister && sign.size === 32 &&
        q instanceof IRRegister && q.size === 32 &&
        addr instanceof IRMemoryRef && !addr.offset &&
        [2, 4, 8].includes(addr.scale)) ||
      !arch.sameRegister(q.name, wide.name) ||
      arch.sameRegister(q.name, x.name) ||
      arch.sameRegister(sign.name, q.name) ||
      arch.sameRegister(sign.name, x.name)
    ) continue;
    const is = (op: IROperand | undefined, reg: IRRegister) =>
      op instanceof IRRegister && op.name === reg.name && op.size === reg.size;
    if (
      !is(mul[0], wide) || !is(mul[1], wide) || !is(shift[0], wide) ||
      immediate(shift[1]) !== 32 ||
      !is(copy, x) || !is(sar[0], sign) || immediate(sar[1]) !== 31 ||
      !is(correction, sign) ||
      !is(scaled, q) || !is(addr.base, wide) || !is(addr.index, wide) ||
      !is(dst, x) || !is(subtract, q)
    ) continue;
    const d = 1 + addr.scale, magic = immediate(mul[2]);
    if (
      !magic || !Number.isSafeInteger(magic) ||
      reciprocalDivisor(32, BigInt(magic), 32n, true) !== BigInt(d) ||
      !flagsDead(insts.slice(i + pattern.length)) ||
      !scratchDead(
        arch,
        [wide.name, sign.name],
        insts.slice(i + pattern.length),
        successors,
        decoded,
      )
    ) continue;
    const divisor = new IRConstant(d, 32);
    const mod = new BinaryOpExpression(
      BinaryOperator.SMod,
      new RegisterExpression(x),
      new ConstantExpression(divisor),
      integerSemantics(32, true),
    );
    insts.splice(
      i,
      pattern.length,
      new IRInstruction(
        run[0].addr,
        run[7].endAddr,
        IROpcode.Mod,
        [x, x, divisor],
        new AssignExpression(new RegisterExpression(x), mod),
        undefined,
        "smod",
      ),
    );
  }
}
