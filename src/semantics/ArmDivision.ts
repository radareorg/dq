import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// ARM32 division operates on words. ESIL uses 64-bit intermediates and
// guards the zero-divisor case with two writes to the same destination.
// Recover a single definition without imposing this policy on other ISAs.
export function armWordDivision(
  mnemonic: string | undefined,
  effect: IRExpression,
): IRExpression {
  if (
    (mnemonic !== "sdiv" && mnemonic !== "udiv") ||
    !(effect instanceof ConditionalEffectExpression) ||
    effect.whenTrue.length !== 1 || effect.whenFalse.length !== 1
  ) return effect;
  const test = effect.condition,
    zero = effect.whenTrue[0],
    divide = effect.whenFalse[0];
  const word = (v: IRExpression): v is RegisterExpression =>
    v instanceof RegisterExpression && v.register.size === 32;
  const constant = (v: IRExpression, n: number) =>
    v instanceof ConstantExpression && v.constant.value === n;
  if (
    !(test instanceof UnaryOpExpression) || test.op !== "!" ||
    !word(test.operand) ||
    !(zero instanceof AssignExpression) ||
    !(divide instanceof AssignExpression) ||
    !word(zero.dst) || !word(divide.dst) ||
    zero.dst.register.name !== divide.dst.register.name ||
    !constant(zero.src, 0)
  ) return effect;
  const signed = mnemonic === "sdiv";
  let value = divide.src;
  if (signed) {
    if (
      !(value instanceof BinaryOpExpression) || value.op !== "&" ||
      !constant(value.left, 0xffffffff)
    ) return effect;
    value = value.right;
  }
  const op = signed ? BinaryOperator.SDiv : BinaryOperator.Div;
  if (
    !(value instanceof BinaryOpExpression) || value.op !== op || value.floating
  ) return effect;
  const input = (v: IRExpression) =>
    !signed
      ? v
      : v instanceof BinaryOpExpression && v.op === BinaryOperator.SignExt &&
          constant(v.right, 32)
      ? v.left
      : undefined;
  const a = input(value.left), b = input(value.right);
  if (
    !a || !b || !word(a) || !word(b) ||
    b.register.name !== test.operand.register.name
  ) return effect;
  const quotient = new BinaryOpExpression(
    op,
    a,
    b,
    integerSemantics(32, signed),
  );
  return new AssignExpression(
    divide.dst,
    new ConditionalExpression(test, zero.src, quotient),
  );
}
