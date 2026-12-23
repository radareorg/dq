// Operate on typed scalar expressions after propagation. Each architecture
// supplies the same word views here, even when the lift used several flag
// effects, register aliases, or an address calculation for multiplication.
import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { rewriteExpressions, someAst } from "../ast/AstTraversal.ts";
import { integerLeaf } from "./IntegerLeaf.ts";
import { scalar } from "./IntegerViews.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { reciprocalDivisor } from "../ir/Reciprocal.ts";
import { typeShape } from "../types/CTypeParser.ts";

function literal(e: ExprNode) {
  return e instanceof ConstExpr && typeof e.value !== "string"
    ? exactInteger(e.value)
    : undefined;
}

function castType(e: ExprNode) {
  if (!(e instanceof CastExpr)) return;
  const type = typeShape(e.toType)?.scalar;
  if (type?.category === "integer") return type;
}

// Only the low bits will be observed by the caller.
function low(e: ExprNode, bits: number): ExprNode {
  while (e instanceof CastExpr && (castType(e)?.bits ?? 0) >= bits) e = e.expr;
  return e;
}

function arithmetic(e: ExprNode, op: Op, bits: number): e is BinaryExpr {
  return e instanceof BinaryExpr && e.op === op && !e.floating &&
    !e.address && (e.integer?.bits ?? 0) >= bits;
}

function division(
  expr: ExprNode,
  x: VarRefExpr,
  divisor: bigint,
  bits: number,
  op: Op,
) {
  const signed = op === Op.SDiv || op === Op.SMod;
  const type = TypeInfo.integer(bits, signed);
  const d = new ConstExpr(expr.addrRange, divisor, type);
  const result = new BinaryExpr(expr.addrRange, op, x, d, type);
  result.integer = integerSemantics(bits, signed);
  result.annotation = expr.annotation;
  return result;
}

function productOf(e: ExprNode, width: number) {
  const product = low(e, width);
  if (!arithmetic(product, Op.Mul, width) || product.integer?.bits !== width) {
    return;
  }
  const { left, right } = product;
  const a = literal(left), b = literal(right);
  if (a !== undefined) return { x: right, m: a };
  if (b !== undefined) return { x: left, m: b };
}

function unsignedDivision(e: BinaryExpr) {
  let width = e.integer?.bits;
  let shift = literal(e.right);
  if (
    !width || e.integer?.signed || shift === undefined || shift < 0n ||
    shift >= width
  ) return;
  let source = e.left;
  // A multiply-high followed by a shift may store the upper half in
  // a narrower register. Only combine shifts if every high bit survives.
  const high = source instanceof CastExpr ? source.expr : source;
  if (arithmetic(high, Op.Shr, 1) && high.integer && !high.integer.signed) {
    const view = castType(source);
    const first = literal(high.right);
    if (
      first === undefined || first * 2n !== BigInt(high.integer.bits) ||
      width < first ||
      source instanceof CastExpr && (!view?.unsigned || view.bits < first)
    ) return;
    shift += first;
    width = high.integer.bits;
    source = high.left;
  }
  const product = productOf(source, width);
  if (!product) return;
  const x = product.x instanceof CastExpr ? product.x.expr : product.x;
  if (!(x instanceof VarRefExpr) || !x.integer) return;
  const cast = castType(product.x);
  if (product.x instanceof CastExpr ? !cast?.unsigned : x.integer.signed) {
    return;
  }
  const bits = cast?.bits ?? x.integer.bits;
  if (x.integer.bits < bits || width < 2 * bits) return;
  const divisor = reciprocalDivisor(bits, product.m, shift, false);
  if (divisor) return division(e, x, divisor, bits, Op.Div);
}

// H = high(signed(x) * signed(m)). If m has its high bit set, adding
// x recovers the high half of signed(x) * unsigned(m) modulo 2^bits.
function signedHigh(expr: ExprNode, bits: number) {
  const e = low(expr, bits);
  let h = e, other: ExprNode | undefined;
  if (arithmetic(e, Op.Add, bits)) {
    const a = low(e.left, bits), b = low(e.right, bits);
    [h, other] = a instanceof VarRefExpr ? [b, a] : [a, b];
  }
  if (
    !arithmetic(h, Op.Shr, 2 * bits) || h.integer?.bits !== 2 * bits ||
    literal(h.right) !== BigInt(bits)
  ) return;
  const product = productOf(h.left, 2 * bits);
  if (
    !product || !arithmetic(product.x, Op.SignExt, 2 * bits) ||
    literal(product.x.right) !== BigInt(bits)
  ) return;
  const x = product.x.left;
  if (!(x instanceof VarRefExpr) || x.integer?.bits !== bits) return;
  const m = BigInt.asIntN(2 * bits, product.m);
  if (m !== BigInt.asIntN(bits, m) || !!other !== (m < 0n)) return;
  if (other) {
    if (
      !(other instanceof VarRefExpr) || other.name !== x.name ||
      (other.integer?.bits ?? 0) < bits
    ) return;
  }
  return { x, m: BigInt.asUintN(bits, m) };
}

// (H >>s k) + (H >>u (bits - 1)) rounds towards zero. Check both
// copies independently, including the input, multiplier and sign views.
function signedDivision(e: BinaryExpr, bits: number) {
  const a = low(e.left, bits), b = low(e.right, bits);
  const [sar, sign] = arithmetic(a, Op.Sar, bits) ? [a, b] : [b, a];
  if (
    !arithmetic(sar, Op.Sar, bits) || !arithmetic(sign, Op.Shr, bits) ||
    literal(sign.right) !== BigInt(bits - 1)
  ) return;
  const count = literal(sar.right);
  if (count === undefined || count < 0n || count >= bits) return;
  let input = sar.left;
  const period = sar.integer?.operandBits ?? sar.integer?.bits;
  if (!period || period < bits) return;
  if (period !== bits) {
    if (
      !arithmetic(input, Op.SignExt, period) ||
      literal(input.right) !== BigInt(bits)
    ) return;
    input = input.left;
  }
  const view = castType(sign.left);
  if (sign.integer?.bits !== bits && !(view?.unsigned && view.bits === bits)) {
    return;
  }
  const high = signedHigh(input, bits), other = signedHigh(sign.left, bits);
  if (!high || !other || high.m !== other.m || high.x.name !== other.x.name) {
    return;
  }
  const divisor = reciprocalDivisor(bits, high.m, BigInt(bits) + count, true);
  if (divisor) return division(e, high.x, divisor, bits, Op.SDiv);
}

// A compiler may instead subtract the sign mask of the original
// dividend from the arithmetic high half. The correction must refer to
// the same signed word and discard exactly its non-sign bits.
function subtractSign(e: BinaryExpr, bits: number) {
  const sign = low(e.right, bits);
  if (
    !arithmetic(sign, Op.Sar, bits) ||
    (sign.integer?.operandBits ?? sign.integer?.bits) !== bits ||
    literal(sign.right) !== BigInt(bits - 1)
  ) return;
  const source = low(sign.left, bits);
  if (!(source instanceof VarRefExpr) || source.integer?.bits !== bits) return;
  let input = low(e.left, bits), count = 0n;
  if (arithmetic(input, Op.Sar, bits)) {
    if ((input.integer?.operandBits ?? input.integer?.bits) !== bits) return;
    const n = literal(input.right);
    if (n === undefined || n < 0n || n >= bits) return;
    count = n;
    input = input.left;
  }
  const high = signedHigh(input, bits);
  if (!high || high.x.name !== source.name) return;
  const d = reciprocalDivisor(bits, high.m, BigInt(bits) + count, true);
  if (d) return division(e, high.x, d, bits, Op.SDiv);
}

// Recognize a small tree of scaled copies of one quotient. Address
// arithmetic can lack an integer tag, so require a narrowing write and
// only use identities valid modulo that width.
function scaledQuotient(
  e: ExprNode,
  bits: number,
  depth = 0,
): { q: BinaryExpr; x: VarRefExpr; d: bigint; factor: bigint } | undefined {
  e = low(e, bits);
  if (
    depth > 5 || !(e instanceof BinaryExpr) || e.floating || e.address ||
    (e.integer && e.integer.bits < bits)
  ) return;
  if (
    (e.op === Op.Div || e.op === Op.SDiv) && e.integer?.bits === bits &&
    e.integer.signed === (e.op === Op.SDiv) &&
    e.left instanceof VarRefExpr && (e.left.integer?.bits ?? 0) >= bits
  ) {
    const d = literal(e.right);
    if (d && d > 1n && d < (1n << BigInt(bits - Number(e.op === Op.SDiv)))) {
      return { q: e, x: e.left, d, factor: 1n };
    }
  }
  if (e.op === Op.Mul || e.op === Op.Shl) {
    const swap = e.op === Op.Mul && e.left instanceof ConstExpr;
    const k = literal(swap ? e.left : e.right);
    if (!k || k < 0n || k >= (1n << BigInt(bits))) return;
    if (e.op === Op.Shl && k >= bits) return;
    const a = scaledQuotient(swap ? e.right : e.left, bits, depth + 1);
    if (a) return { ...a, factor: a.factor * (e.op === Op.Shl ? 1n << k : k) };
  }
  if (e.op !== Op.Add && e.op !== Op.Sub) return;
  const a = scaledQuotient(e.left, bits, depth + 1);
  if (!a) return;
  const b = scaledQuotient(e.right, bits, depth + 1);
  if (!b || a.x.name !== b.x.name || a.d !== b.d || a.q.op !== b.q.op) return;
  return {
    ...a,
    factor: e.op === Op.Add ? a.factor + b.factor : a.factor - b.factor,
  };
}

function remainder(e: BinaryExpr, bits: number) {
  const scaled = scaledQuotient(e.right, bits);
  if (
    !scaled || (e.op === Op.Sub ? scaled.factor : -scaled.factor) !== scaled.d
  ) return;
  const { q, x, d } = scaled;
  const matches = (item: ExprNode) => {
    const v = low(item, bits);
    return v instanceof VarRefExpr && v.name === x.name &&
      (v.integer?.bits ?? 0) >= bits;
  };
  const mod = division(e, x, d, bits, q.op === Op.Div ? Op.Mod : Op.SMod);
  if (matches(e.left)) return mod;
  // (a + x) + (q - q * (d + 1)) is also a + x % d at word width.
  const sum = low(e.left, bits);
  if (arithmetic(sum, Op.Add, bits)) {
    const keep = matches(sum.left)
      ? sum.right
      : matches(sum.right)
      ? sum.left
      : undefined;
    if (keep) {
      const result = new BinaryExpr(e.addrRange, Op.Add, keep, mod, e.typeInfo);
      result.integer = e.integer;
      result.annotation = e.annotation;
      return result;
    }
  }
}

// Called only on plain scalar locals admitted by IntegerCleanup.
export function recoverConstantDivision(expr: ExprNode): ExprNode {
  if (
    expr instanceof BinaryExpr && !expr.floating && !expr.address &&
    (expr.op === Op.Shr || expr.op === Op.UShr)
  ) {
    return unsignedDivision(expr) ?? expr;
  }
  const cast = castType(expr);
  const bits = cast?.bits ?? expr.integer?.bits;
  if (!bits || ![8, 16, 32, 64].includes(bits)) return expr;
  const e = expr instanceof CastExpr ? expr.expr : expr;
  if (!arithmetic(e, Op.Add, bits) && !arithmetic(e, Op.Sub, bits)) return expr;
  const result =
    (e.op === Op.Add ? signedDivision(e, bits) : subtractSign(e, bits)) ||
    remainder(e, bits);
  if (!result) return expr;
  if (expr instanceof CastExpr) {
    expr.expr = result;
    return expr;
  }
  return result;
}

// Follow typed local definitions before normal propagation. Only replace
// the leaf if the entire returned expression reduces to a proven quotient
// or remainder. integerLeaf retains the width of every intermediate write.
export function recoverDivisionLeaf(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
) {
  if (
    fn.body.statements.length < 2 ||
    !someAst(fn.body, (e) => e instanceof BinaryExpr && e.op === Op.Mul)
  ) return false;
  const value = integerLeaf(fn, types);
  const width = scalar(fn.signature.returnType)?.bits;
  if (!value || !width) return false;
  const result = rewriteExpressions(value, recoverConstantDivision);
  if (!(result instanceof BinaryExpr || result instanceof CastExpr)) {
    return false;
  }
  const q = low(result, width);
  if (
    !(q instanceof BinaryExpr) ||
    ![Op.Div, Op.Mod, Op.SDiv, Op.SMod].includes(q.op as Op) ||
    q.integer?.bits !== width || !(q.left instanceof VarRefExpr) ||
    !(q.right instanceof ConstExpr)
  ) return false;
  fn.body.statements = [new ReturnNode(fn.body.addrRange, result)];
  return true;
}
