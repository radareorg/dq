import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { typeShape } from "../types/CTypeParser.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { TypeInfo } from "../ir/IR.ts";

/** Offset in bytes first, then select the width of the actual access. */
export function interiorAddress(
  base: ExprNode,
  offset: number,
  element: TypeInfo,
  bits: number,
): CastExpr {
  const range = base.addrRange;
  const bytes = new CastExpr(
    range,
    TypeInfo.pointer(TypeInfo.integer(8, false), bits),
    base,
  );
  const at = new BinaryExpr(
    range,
    BinaryOperator.Add,
    bytes,
    new ConstExpr(range, offset),
  );
  return new CastExpr(range, TypeInfo.pointer(element, bits), at);
}

/** A byte-addressed pointer plus an element-scaled index. */
export function indexedByteAddress(
  expression: ExprNode,
  elementBytes: number,
): { base: ExprNode; index: ExprNode } | undefined {
  const stripAddress = (node: ExprNode): ExprNode =>
    node instanceof CastExpr && node.registerTruncation && node.address
      ? stripAddress(node.expr)
      : node;
  const sum = stripAddress(expression);
  if (!(sum instanceof BinaryExpr) || sum.op !== BinaryOperator.Add) return;
  const pointer = (node: ExprNode) =>
    node.address || typeShape(node.typeInfo)?.pointerDepth;
  const base = pointer(sum.left)
    ? sum.left
    : pointer(sum.right)
    ? sum.right
    : undefined;
  if (!base) return;
  let offset = base === sum.left ? sum.right : sum.left;
  let truncatedBits: number | undefined;
  if (offset instanceof CastExpr && offset.registerTruncation) {
    truncatedBits = offset.integer?.bits;
    offset = offset.expr;
  }
  if (!(offset instanceof BinaryExpr)) return;
  let index: ExprNode;
  const constant = offset.right;
  if (!(constant instanceof ConstExpr) || typeof constant.value !== "number") {
    return;
  }
  if (
    offset.op === BinaryOperator.Shl &&
    Number.isInteger(constant.value) && constant.value >= 0 &&
    constant.value <= 3 && 2 ** constant.value === elementBytes
  ) index = offset.left;
  else if (
    offset.op === BinaryOperator.Mul && constant.value === elementBytes
  ) index = offset.left;
  else return;
  if (truncatedBits) {
    // A 32-bit write of (index << 2) discards the top two index bits.
    // Keep that modulo operation when recovering the element subscript.
    const mask = (1n << BigInt(truncatedBits)) / BigInt(elementBytes) - 1n;
    const masked = new BinaryExpr(
      offset.addrRange,
      BinaryOperator.And,
      index,
      new ConstExpr(
        offset.addrRange,
        (mask <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(mask) : mask) as any,
      ),
    );
    masked.integer = integerSemantics(truncatedBits);
    index = masked;
  } else if (
    index instanceof VarRefExpr && index.integer && !index.integer.signed &&
    !typeShape(index.typeInfo)?.scalar?.unsigned
  ) {
    // A signed source parameter may carry an unsigned machine register view.
    index = new CastExpr(
      index.addrRange,
      TypeInfo.integer(index.integer.bits, false),
      index,
    );
  }
  return { base: stripAddress(base), index };
}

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
