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
  const scaled = scaledByteIndex(base === sum.left ? sum.right : sum.left);
  if (!scaled || scaled.scale !== elementBytes) return;
  return { base: stripAddress(base), index: scaled.index };
}

/** Recover a byte stride without discarding the machine view of the index.
 * A narrowing of the product is distinct from a narrowing of its input. */
export function scaledByteIndex(expression: ExprNode) {
  let offset = expression;
  let truncatedBits: number | undefined;
  if (offset instanceof CastExpr && offset.registerTruncation) {
    if (!offset.integer || offset.integer.signed) return;
    truncatedBits = offset.integer.bits;
    offset = offset.expr;
  }
  if (!(offset instanceof BinaryExpr) || offset.floating) return;
  let index = offset.left, constant = offset.right;
  if (offset.op === BinaryOperator.Mul && index instanceof ConstExpr) {
    [index, constant] = [constant, index];
  }
  if (
    !(constant instanceof ConstExpr) || typeof constant.value !== "number" ||
    !Number.isSafeInteger(constant.value)
  ) return;
  const n = constant.value;
  const scale = offset.op === BinaryOperator.Shl && n >= 0 && n < 53
    ? 2 ** n
    : offset.op === BinaryOperator.Mul
    ? n
    : undefined;
  if (!scale || scale < 1) return;
  if (truncatedBits) {
    // A 32-bit write of (index << 2) discards the top two index bits.
    // Keep that modulo operation when recovering the element subscript.
    const modulus = 1n << BigInt(truncatedBits);
    if (modulus % BigInt(scale)) return;
    const mask = modulus / BigInt(scale) - 1n;
    const masked = new BinaryExpr(
      offset.addrRange,
      BinaryOperator.And,
      index,
      new ConstExpr(
        offset.addrRange,
        mask <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(mask) : mask,
      ),
    );
    masked.integer = integerSemantics(truncatedBits);
    index = masked;
  } else if (index instanceof VarRefExpr && index.integer) {
    const { bits, signed } = index.integer;
    const scalar = typeShape(index.typeInfo)?.scalar;
    if (scalar?.bits !== bits || !!scalar.unsigned === signed) {
      const view = new CastExpr(
        index.addrRange,
        TypeInfo.integer(bits, signed),
        index,
      );
      view.requiredInC = true;
      index = view;
    }
  }
  return { scale, index };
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
