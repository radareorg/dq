import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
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

// Only discard the two temporaries if both and the arithmetic flags are
// overwritten before use in this same block. Reject implicit register reads.
function overwritten(
  insts: IRInstruction[],
  start: number,
  regs: IRRegister[],
  arch: ArchModel,
) {
  let flags = true;
  for (let i = start; i < insts.length; i++) {
    const inst = insts[i];
    const [dst, src] = inst.operands;
    if (
      !(dst instanceof IRRegister) || dst.size < 32 ||
      inst.operands.length !== 2
    ) return false;
    const live = (r?: IRRegister) =>
      regs.some((tmp) => arch.sameRegister(tmp.name, r?.name));
    switch (inst.mnemonic) {
      case "mov":
      case "movsxd":
        if (
          !(src instanceof IRConstant ||
            src instanceof IRRegister && !live(src))
        ) return false;
        break;
      case "lea":
        if (
          !(src instanceof IRMemoryRef) || live(src.base) || live(src.index)
        ) return false;
        break;
      case "shl": {
        const shift = immediate(src);
        if (!shift || shift < 1 || shift >= dst.size || live(dst)) return false;
        flags = false;
        break;
      }
      default:
        return false;
    }
    regs = regs.filter((tmp) => !arch.sameRegister(dst.name, tmp.name));
    if (!regs.length && !flags) return true;
  }
  return false;
}

// Signed 32-bit reciprocal division followed by x - q*(1 + scale).
// Use decoded x86 operands before propagation obscures the 32/64-bit views.
export function recoverX86Remainders(insts: IRInstruction[], arch: ArchModel) {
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
      !overwritten(insts, i + pattern.length, [wide, sign], arch)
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
