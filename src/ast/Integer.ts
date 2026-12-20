import { CastExpr, ConstExpr, ExprNode } from "./HighLevelAST.ts";
import { TypeInfo } from "../ir/Operands.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

/** Inlining a register definition must retain the write's truncation. */
export function truncateInteger(value: ExprNode, bits: number): ExprNode {
  if (value.address && bits >= value.address.bits) return value;
  if (!value.integer || value.integer.bits <= bits || bits > 64) return value;
  if (
    value instanceof ConstExpr && typeof value.value !== "string" &&
    BigInt(value.value) >= 0n && BigInt(value.value) < (1n << BigInt(bits))
  ) return value;
  const type = TypeInfo.integer(bits, false);
  type.signed = false;
  const cast = new CastExpr(value.addrRange, type, value);
  cast.registerTruncation = true;
  cast.integer = integerSemantics(bits);
  return cast;
}
