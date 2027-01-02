import { dividendExtension } from "../arch/Instructions.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRExpression,
  type IRInstruction,
  IRRegister,
  isPlainValue,
  RegisterExpression,
  someRegisterRead,
  someRegisterWrite,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";

function literal(value: IRExpression, n: number) {
  return value instanceof ConstantExpression &&
    Number(value.constant.value) === n;
}

function reg(value: IRExpression, name: string, bits: number) {
  return value instanceof RegisterExpression && value.register.name === name &&
    value.register.size === bits;
}

function plain(inst: IRInstruction) {
  return !inst.unlifted?.length && !inst.sourceStatement && !inst.delaySlots &&
    !inst.foldedInto && !instructionHasStateBarrier(inst);
}

// The hardware concatenates two words. With a matching CDQ/CQO the high
// word is entirely sign bits. This also avoids a shift by 64 in a 64-bit
// ESIL value. Save the remainder before the quotient replaces the low word.
export function recoverX86Divisions(insts: IRInstruction[], arch: ArchModel) {
  for (const [i, div] of insts.entries()) {
    if (
      div.mnemonic !== "idiv" || !plain(div) || div.operandSource !== "opex" ||
      div.operands.length !== 1
    ) continue;
    const divisor = div.operands[0];
    if (!(divisor instanceof IRRegister) || ![32, 64].includes(divisor.size)) {
      continue;
    }
    const bits = divisor.size;
    const lo = bits === 32 ? "eax" : "rax", hi = bits === 32 ? "edx" : "rdx";
    const pair = (r: string) =>
      arch.sameRegister(r, lo) || arch.sameRegister(r, hi);
    if (pair(divisor.name)) continue;

    // A compiler may finish computing the divisor after sign extension.
    // Only cross independent, register-only instructions in this block.
    let j = i - 1;
    for (; j >= 0; j--) {
      const inst = insts[j];
      if (
        !/^(mov|movsxd|add|sub)$/.test(inst.mnemonic ?? "") ||
        inst.endAddr !== insts[j + 1].addr || !plain(inst) ||
        !instructionExprs(inst).length ||
        someRegisterWrite(inst, pair) ||
        instructionExprs(inst).some((e) =>
          !(e instanceof AssignExpression &&
            e.dst instanceof RegisterExpression &&
            isPlainValue(e.src, false)) ||
          someRegisterRead(e, (r) => pair(r.name))
        )
      ) break;
    }
    const ext = insts[j];
    if (
      !ext || ext.endAddr !== insts[j + 1].addr || !plain(ext) ||
      dividendExtension(ext.mnemonic)?.bits !== bits
    ) continue;
    const [clear, sign, ...extra] = instructionExprs(ext);
    if (
      extra.length || !(clear instanceof AssignExpression) ||
      !reg(clear.dst, hi, bits) || !literal(clear.src, 0) ||
      !(sign instanceof ConditionalEffectExpression) ||
      sign.whenFalse.length || sign.whenTrue.length !== 1 ||
      !(sign.condition instanceof BinaryOpExpression) ||
      sign.condition.op !== Op.Shr ||
      !reg(sign.condition.left, lo, bits) ||
      !literal(sign.condition.right, bits - 1)
    ) continue;
    const fill = sign.whenTrue[0];
    if (
      !(fill instanceof AssignExpression) || !reg(fill.dst, hi, bits) ||
      !literal(fill.src, bits === 32 ? 0xffffffff : -1)
    ) continue;

    const [rem, quot, restore, ...tail] = instructionExprs(div);
    if (
      tail.length || !(rem instanceof AssignExpression &&
        rem.dst instanceof RegisterExpression && rem.dst.register.temporary &&
        quot instanceof AssignExpression && reg(quot.dst, lo, bits) &&
        restore instanceof AssignExpression && reg(restore.dst, hi, bits) &&
        sameIRValue(restore.src, rem.dst))
    ) continue;
    const r = rem.src, q = quot.src;
    if (
      !(r instanceof BinaryOpExpression && r.op === Op.SMod &&
        q instanceof BinaryOpExpression && q.op === Op.SDiv) ||
      r.floating || q.floating ||
      !sameIRValue(r.left, q.left) || !sameIRValue(r.right, q.right)
    ) continue;
    const sum = q.left, denom = q.right;
    if (
      !(sum instanceof BinaryOpExpression && sum.op === Op.Add &&
        reg(sum.left, lo, bits) && sum.right instanceof BinaryOpExpression &&
        sum.right.op === Op.Shl && reg(sum.right.left, hi, bits) &&
        literal(sum.right.right, bits) && denom instanceof BinaryOpExpression &&
        denom.op === Op.SignExt && reg(denom.left, divisor.name, bits) &&
        literal(denom.right, bits))
    ) continue;
    const signed = integerSemantics(bits, true);
    rem.src = new BinaryOpExpression(Op.SMod, sum.left, denom.left, signed);
    quot.src = new BinaryOpExpression(Op.SDiv, sum.left, denom.left, signed);
    // Keep the high word defined even in views without dead-store elimination.
    ext.expr = new AssignExpression(
      clear.dst,
      new BinaryOpExpression(
        Op.Sar,
        sign.condition.left,
        sign.condition.right,
        signed,
      ),
    );
    ext.exprs = [ext.expr];
  }
}
