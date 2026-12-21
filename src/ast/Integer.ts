import { exactInteger } from "../ir/ConstantFolding.ts";
import { typeShape } from "../types/CTypeParser.ts";
import {
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
} from "./HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/Operands.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

/** Inlining a register definition must retain the write's truncation. */
export function truncateInteger(value: ExprNode, bits: number): ExprNode {
  if (value.address && bits >= value.address.bits) return value;
  const width = value.integer?.bits ??
    (value instanceof ConditionalExpr
      ? Math.max(
        value.whenTrue.integer?.bits ?? 0,
        value.whenFalse.integer?.bits ?? 0,
      )
      : 0);
  if (width <= bits || bits > 64) return value;
  if (
    value instanceof ConstExpr && typeof value.value !== "string" &&
    BigInt(value.value) >= 0n && BigInt(value.value) < (1n << BigInt(bits))
  ) return value;
  // C has no one-bit integer. A comparison is already a single bit.
  if (bits === 1) {
    if (
      value instanceof BinaryExpr &&
      /^(?:==|!=|<=?|>=?|&&|\|\|)$/.test(String(value.op))
    ) return value;
    const low = new BinaryExpr(
      value.addrRange,
      BinaryOperator.And,
      value,
      new ConstExpr(value.addrRange, 1),
    );
    low.integer = integerSemantics(width);
    return low;
  }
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

/** Interpret bits at a known integer conversion boundary, not at a register write. */
export function convertIntegerLiteral<T extends AstNode | undefined>(
  expr: T,
  type: TypeInfo | undefined,
): T | ConstExpr {
  if (
    !(expr instanceof ConstExpr) || !type ||
    (typeof expr.value !== "number" && typeof expr.value !== "bigint") ||
    type.isPointer || type.isArray ||
    expr.literalKind || expr.asciiComment !== undefined ||
    expr.doubleValue !== undefined
  ) return expr;
  const shape = typeShape(type);
  const scalar = shape?.scalar;
  if (
    shape?.pointerDepth || shape?.arraySuffix || expr.address ||
    (type.signed === undefined &&
      (!scalar || !["integer", "character"].includes(scalar.category)))
  ) return expr;
  const bits = type.signed !== undefined ? type.size : scalar?.bits;
  if (!bits || !Number.isInteger(bits) || bits < 1 || bits > 64) return expr;
  const value = exactInteger(expr.value);
  if (value === undefined) return expr;
  const unsigned = type.signed !== undefined ? !type.signed : scalar?.unsigned;
  const converted = unsigned
    ? BigInt.asUintN(bits, value)
    : BigInt.asIntN(bits, value);
  const numeric = Number(converted);
  const result = new ConstExpr(
    expr.addrRange,
    Number.isSafeInteger(numeric) ? numeric : converted,
    type,
  );
  result.integerFormat = expr.integerFormat;
  return result;
}

/** Source-proven wrapping is always visible. Recompilation must also
 * preserve modular machine arithmetic under checked build settings. */
export function wrappingArithmetic(expr: BinaryExpr, recompile: boolean) {
  if (
    expr.floating || expr.address ||
    !(expr.wrapsInteger || recompile && expr.integer?.overflow === "wrap")
  ) return;
  const op = expr.op;
  if (op === "+" || op === "-" || op === "*") return op;
}
