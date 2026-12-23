// A projection maps each output bit to one input bit. Missing bits are
// zero. Overlapping sources can only be combined if they agree exactly.
import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { TypeInfo } from "../ir/IR.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { typeShape } from "../types/CTypeParser.ts";

type Bits = Map<number, number>;
function literal(expr: ExprNode) {
  return expr instanceof ConstExpr && typeof expr.value !== "string"
    ? exactInteger(expr.value)
    : undefined;
}
export function bitProjection(
  root: ExprNode,
  leaf: (expr: ExprNode) => Bits | undefined,
  width = 64,
): Bits | undefined {
  let budget = 512;
  function visit(expr: ExprNode, limit: number): Bits | undefined {
    if (--budget < 0 || expr.address) return;
    if (expr instanceof CastExpr) {
      const type = typeShape(expr.toType);
      if (
        type?.scalar?.category !== "integer" || type.pointerDepth ||
        type.arraySuffix ||
        !type.scalar.unsigned && type.scalar.bits < limit
      ) return;
      return visit(expr.expr, Math.min(limit, type.scalar.bits));
    }
    if (!(expr instanceof BinaryExpr)) {
      const bits = leaf(expr);
      if (bits) {
        for (const bit of bits.keys()) if (bit >= limit) bits.delete(bit);
      }
      return bits;
    }
    if (expr.floating) return;
    const size = expr.integer?.bits ?? width;
    if (size > 64) return;
    limit = Math.min(limit, size);
    if (expr.op === "|") {
      const left = visit(expr.left, limit), right = visit(expr.right, limit);
      if (!left || !right) return;
      for (const [bit, source] of right) {
        if (left.has(bit) && left.get(bit) !== source) return;
        left.set(bit, source);
      }
      return left;
    }
    if (expr.op === "&") {
      const left = literal(expr.left), mask = left ?? literal(expr.right);
      if (mask === undefined) return;
      const bits = visit(left === undefined ? expr.left : expr.right, limit);
      if (bits) {
        for (const bit of bits.keys()) {
          if (!(mask & (1n << BigInt(bit)))) bits.delete(bit);
        }
      }
      return bits;
    }
    if (expr.op !== "<<" && expr.op !== ">>" && expr.op !== ">>>") return;
    const count = literal(expr.right);
    if (count === undefined || count < 0n || count >= size) return;
    const shift = expr.op === "<<" ? Number(count) : -Number(count);
    const bits = visit(expr.left, size);
    if (!bits) return;
    const result: Bits = new Map();
    for (const [bit, source] of bits) {
      if (bit + shift >= 0 && bit + shift < limit) {
        result.set(bit + shift, source);
      }
    }
    return result;
  }
  return visit(root, width);
}

function permutation(
  source: ExprNode,
  original: ExprNode,
  width: number,
  op: UnaryOperator,
) {
  const result = new UnaryExpr(
    original.addrRange,
    op,
    source,
    TypeInfo.integer(width, false),
  );
  result.integer = integerSemantics(width);
  return result;
}

// Called inside the scalar subset of IntegerCleanup. Memory byte assembly
// uses the same proof with a different leaf and an explicit byte order.
export function recoverPermutation(expr: ExprNode): ExprNode {
  if (
    expr instanceof BinaryExpr && expr.op === ">>" && !expr.floating &&
    expr.integer && expr.integer.bits >= 32 && literal(expr.right) === 16n
  ) {
    const left =
      expr.left instanceof CastExpr && expr.left.toType.name === "uint32_t"
        ? expr.left.expr
        : expr.left;
    if (
      left instanceof UnaryExpr && left.op === UnaryOperator.ByteSwap &&
      left.integer?.bits === 32
    ) {
      return permutation(left.operand, expr, 16, UnaryOperator.ByteSwap);
    }
  }
  const root = expr instanceof CastExpr ? expr.expr : expr;
  if (!(root instanceof BinaryExpr && root.op === "|" && root.integer)) {
    return expr;
  }
  const shape = expr instanceof CastExpr
    ? typeShape(expr.toType)?.scalar
    : undefined;
  if (
    expr instanceof CastExpr &&
    (shape?.category !== "integer" || !shape.unsigned ||
      expr.toType.isPointer || expr.toType.isArray)
  ) return expr;
  let source: VarRefExpr | undefined;
  const bits = bitProjection(root, (leaf) => {
    if (
      !(leaf instanceof VarRefExpr) || source && source.name !== leaf.name ||
      /\bvolatile\b/.test(leaf.typeInfo?.name ?? "")
    ) return;
    const width = leaf.integer?.bits ?? leaf.typeInfo?.size;
    if (
      !width || width > 64 ||
      source && (source.integer?.bits ?? source.typeInfo?.size) !== width
    ) return;
    source ??= leaf;
    return new Map(Array.from({ length: width }, (_, i) => [i, i]));
  }, shape?.bits ?? root.integer.bits);
  if (!source || !bits || ![16, 32, 64].includes(bits.size)) return expr;
  const width = bits.size;
  let swap = true, reverse = true;
  for (let i = 0; i < width; i++) {
    swap &&= bits.get(i) === (i ^ (width - 8));
    reverse &&= bits.get(i) === width - i - 1;
  }
  return swap || reverse
    ? permutation(
      source,
      expr,
      width,
      swap ? UnaryOperator.ByteSwap : UnaryOperator.BitReverse,
    )
    : expr;
}
