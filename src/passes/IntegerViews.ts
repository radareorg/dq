import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { typeShape } from "../types/CTypeParser.ts";

export function scalar(type?: TypeInfo) {
  if (type && /\b(?:volatile|_Atomic)\b/.test(type.name)) return;
  const shape = typeShape(type);
  if (
    !shape || shape.pointerDepth || shape.arraySuffix ||
    !["boolean", "integer"].includes(shape.scalar?.category ?? "")
  ) return;
  return shape.scalar;
}

export function literal(expr: ExprNode): bigint | undefined {
  return expr instanceof ConstExpr && typeof expr.value !== "string"
    ? exactInteger(expr.value)
    : undefined;
}

// Only skip conversions and masks that retain every bit being observed.
export function low(expr: ExprNode, bits: number): ExprNode {
  while (true) {
    if (expr instanceof CastExpr) {
      const type = scalar(expr.toType);
      if (!type || type.category === "boolean" || type.bits < bits) break;
      expr = expr.expr;
      continue;
    }
    if (
      !(expr instanceof BinaryExpr) || !expr.integer || expr.integer.bits < bits
    ) break;
    if (expr.op === "signext") {
      const width = literal(expr.right);
      if (width === undefined || width < bits || width > expr.integer.bits) {
        break;
      }
      expr = expr.left;
    } else if (expr.op === "&") {
      if (allOnes(expr.left, bits)) expr = expr.right;
      else if (allOnes(expr.right, bits)) expr = expr.left;
      else break;
    } else break;
  }
  return expr;
}

export function allOnes(expr: ExprNode, bits: number): boolean {
  const mask = literal(expr);
  return mask !== undefined && BigInt.asIntN(bits, mask) === -1n;
}

export function sameInput(a: ExprNode, b: ExprNode, bits: number): boolean {
  a = low(a, bits);
  b = low(b, bits);
  if (
    a instanceof CastExpr && b instanceof CastExpr &&
    a.toType.name === b.toType.name
  ) {
    const type = scalar(a.toType);
    return !!type && type.category !== "boolean" &&
      sameInput(a.expr, b.expr, type.bits);
  }
  if (a instanceof VarRefExpr && b instanceof VarRefExpr) {
    return a.name === b.name && (a.integer?.bits ?? bits) >= bits &&
      (b.integer?.bits ?? bits) >= bits;
  }
  const x = literal(a), y = literal(b);
  return x !== undefined && y !== undefined &&
    BigInt.asUintN(bits, x) === BigInt.asUintN(bits, y);
}
