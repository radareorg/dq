import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

// Count the prefix of reversed bits, or the ones below the lowest
// set bit. Both identities return the word width for a zero input.
export function recoverBitCount(expr: ExprNode): ExprNode {
  if (!expr.integer) return expr;
  const ctz = (value: ExprNode, width: number) => {
    const count = new BinaryExpr(
      expr.addrRange,
      BinaryOperator.Ctz,
      value,
      new ConstExpr(expr.addrRange, width),
      TypeInfo.integer(width, false),
    );
    count.integer = integerSemantics(width);
    return count;
  };
  if (
    expr instanceof BinaryExpr && expr.op === "clz" && !expr.floating &&
    expr.right instanceof ConstExpr
  ) {
    const width = Number(expr.right.value);
    if (![8, 16, 32, 64].includes(width) || width > expr.integer.bits) {
      return expr;
    }
    let input = expr.left;
    if (
      input instanceof CastExpr && input.toType.name === "uint" + width + "_t"
    ) input = input.expr;
    if (
      input instanceof UnaryExpr && input.op === "bitreverse" &&
      input.integer?.bits === width
    ) {
      return ctz(input.operand, width);
    }
  }
  if (!(expr instanceof UnaryExpr && expr.op === "popcnt")) return expr;
  const and = expr.operand;
  if (
    !(and instanceof BinaryExpr && and.op === "&" && !and.floating &&
      and.integer)
  ) return expr;
  const width = and.integer.bits;
  if (![8, 16, 32, 64].includes(width) || width > expr.integer.bits) {
    return expr;
  }
  for (const [sub, neg] of [[and.left, and.right], [and.right, and.left]]) {
    if (
      sub instanceof BinaryExpr && sub.op === "-" && !sub.floating &&
      sub.integer?.bits === width &&
      sub.right instanceof ConstExpr &&
      (sub.right.value === 1 || sub.right.value === 1n) &&
      sub.left instanceof VarRefExpr && neg instanceof UnaryExpr &&
      neg.op === "~" &&
      neg.integer?.bits === width && neg.operand instanceof VarRefExpr &&
      neg.operand.name === sub.left.name &&
      neg.operand.integer?.bits === sub.left.integer?.bits &&
      !/\bvolatile\b/.test(sub.left.typeInfo?.name ?? "")
    ) {
      return ctz(sub.left, width);
    }
  }
  return expr;
}
