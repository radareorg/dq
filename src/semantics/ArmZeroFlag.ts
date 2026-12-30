import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

const binary = (expr: IRExpression, op: string): expr is BinaryOpExpression =>
  expr instanceof BinaryOpExpression && expr.op === op && !expr.floating;
const constant = (expr: IRExpression, n: number) =>
  expr instanceof ConstantExpression && expr.constant.value === n;

function word(expr: IRExpression) {
  if (expr instanceof RegisterExpression && expr.register.size === 32) {
    return expr;
  }
  if (
    binary(expr, "&") && constant(expr.left, 0xffffffff) &&
    expr.right instanceof ConstantExpression
  ) {
    const n = expr.right.constant.value;
    if (typeof n === "bigint" || Number.isSafeInteger(n)) {
      return new ConstantExpression(
        new IRConstant(Number(BigInt.asUintN(32, BigInt(n))), 32),
      );
    }
  }
}

// Z after word subtraction tests (a + (~b + 1)) mod 2^32 == 0.
// Recover equality at the flag write, before either input can change.
// Keep the original arithmetic for carry, overflow and the destination.
export function recoverArmZeroFlag(effect: IRExpression) {
  if (
    !(effect instanceof AssignExpression) ||
    !(effect.dst instanceof RegisterExpression) ||
    effect.dst.register.name !== "zf" ||
    !(effect.src instanceof UnaryOpExpression) || effect.src.op !== "!" ||
    effect.src.floating
  ) return;
  const truncated = effect.src.operand;
  if (!binary(truncated, "&") || !constant(truncated.left, 0xffffffff)) return;
  const sum = truncated.right;
  if (
    !binary(sum, "+") || !binary(sum.right, "+") ||
    !constant(sum.right.right, 1)
  ) return;
  const complement = sum.right.left;
  if (!binary(complement, "^") || !constant(complement.left, 0xffffffff)) {
    return;
  }
  const lhs = word(sum.left), rhs = word(complement.right);
  if (lhs && rhs) {
    effect.src = new BinaryOpExpression("==", lhs, rhs, integerSemantics(32));
  }
}
