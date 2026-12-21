import { BinaryExpr, CastExpr, ConstExpr, ExprNode } from "./HighLevelAST.ts";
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

/** The high word of ESIL L*. Ordinary wrapping 64-bit products cannot match. */
export function unsignedHighProduct(n: BinaryExpr) {
  const product = n.left;
  if (
    n.op === ">>" && n.integer?.bits === 128 && !n.integer.signed &&
    !n.floating && n.right instanceof ConstExpr &&
    (n.right.value === 64 || n.right.value === 64n) &&
    product instanceof BinaryExpr && product.op === "*" && !product.floating &&
    product.integer?.bits === 128 && !product.integer.signed &&
    (product.left.integer?.bits ?? 129) <= 64 &&
    (product.right.integer?.bits ?? 129) <= 64
  ) return product;
}
