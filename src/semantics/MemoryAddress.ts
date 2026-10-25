import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

/** Recover a byte offset without guessing a pointee or struct layout. */
export function constantByteAddress(
  expression: ExprNode,
  pointerBits?: number,
): { base: VarRefExpr; offset: number } | undefined {
  const strip = (node: ExprNode): ExprNode => {
    if (node instanceof CastExpr && /\*/.test(node.toType.name)) {
      return strip(node.expr);
    }
    if (
      node instanceof BinaryExpr && node.op === BinaryOperator.And &&
      pointerBits
    ) {
      const mask = node.left instanceof ConstExpr ? node.left : node.right;
      const value = mask === node.left ? node.right : node.left;
      if (
        mask instanceof ConstExpr && typeof mask.value === "number" &&
        Number.isSafeInteger(mask.value) &&
        BigInt(mask.value) === (1n << BigInt(pointerBits)) - 1n
      ) return strip(value);
    }
    return node;
  };
  const node = strip(expression);
  if (node instanceof VarRefExpr) return { base: node, offset: 0 };
  if (
    node instanceof BinaryExpr &&
    [BinaryOperator.Add, BinaryOperator.Sub].includes(node.op)
  ) {
    const left = constantByteAddress(node.left, pointerBits);
    const right = strip(node.right);
    if (
      left && right instanceof ConstExpr && typeof right.value === "number" &&
      Number.isSafeInteger(right.value)
    ) {
      return {
        base: left.base,
        offset: left.offset +
          (node.op === BinaryOperator.Add ? right.value : -right.value),
      };
    }
    if (
      node.op === BinaryOperator.Add && node.left instanceof ConstExpr &&
      typeof node.left.value === "number"
    ) {
      const address = constantByteAddress(node.right, pointerBits);
      if (address && Number.isSafeInteger(node.left.value)) {
        return { base: address.base, offset: address.offset + node.left.value };
      }
    }
  }
  return undefined;
}
