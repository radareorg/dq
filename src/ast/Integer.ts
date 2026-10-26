import { CastExpr, ConstExpr, ExprNode } from "./HighLevelAST.ts";
import { type PrimitiveType, TypeKind } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

/** Inlining a register definition must retain the write's truncation. */
export function truncateInteger(value: ExprNode, bits: number): ExprNode {
  if (!value.integer || value.integer.bits <= bits || bits >= 64) return value;
  if (
    value instanceof ConstExpr && typeof value.value !== "string" &&
    BigInt(value.value) >= 0n && BigInt(value.value) < (1n << BigInt(bits))
  ) return value;
  const type: PrimitiveType = {
    kind: TypeKind.Primitive,
    name: `uint${bits}_t`,
    size: bits,
    signed: false,
  };
  const cast = new CastExpr(value.addrRange, type, value);
  cast.integer = integerSemantics(bits);
  return cast;
}
