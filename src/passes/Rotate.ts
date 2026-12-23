import {
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ExprNode,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { literal, low, sameInput, scalar } from "./IntegerViews.ts";
import { integerLeaf } from "./IntegerLeaf.ts";

// A masked count is a residue modulo the word width. Do not equate
// arbitrary shift counts with residues: a shift may instead produce zero.
function masked(e: ExprNode, bits: number) {
  const n = BigInt(bits);
  let x = e;
  while (
    x instanceof CastExpr && (scalar(x.toType)?.bits ?? 0) >= Math.log2(bits)
  ) x = x.expr;
  if (!(x instanceof BinaryExpr)) return;
  if (
    x.op === "%" && x.integer && !x.integer.signed && literal(x.right) === n
  ) return x.left;
  if (x.op === "&") {
    if (literal(x.left) === n - 1n) return x.right;
    if (literal(x.right) === n - 1n) return x.left;
  }
}

function count(e: ExprNode, bits: number) {
  const width = Math.log2(bits);
  let x = e, negative = false;
  for (let i = 0; i < 16; i++) {
    x = low(x, width);
    const inner = masked(x, bits);
    if (inner) {
      x = inner;
      continue;
    }
    if (
      x instanceof BinaryExpr && x.op === "-" &&
      (literal(x.left) === 0n || literal(x.left) === BigInt(bits))
    ) {
      negative = !negative;
      x = x.right;
      continue;
    }
    if (x instanceof VarRefExpr && (x.integer?.bits ?? width) >= width) {
      return { x, negative };
    }
    break;
  }
}
function guard(e: ExprNode, bits: number) {
  let test = e, zero = false;
  if (
    e instanceof BinaryExpr && (e.op === "==" || e.op === "!=") &&
    literal(e.right) === 0n
  ) {
    test = e.left;
    zero = e.op === "==";
  }
  const base = masked(test, bits);
  const c = base && count(base, bits);
  return c && { name: c.x.name, zero };
}

function narrow(e: ExprNode, bits: number): boolean {
  if (e instanceof CastExpr) {
    const t = scalar(e.toType);
    return !!t &&
      (t.bits === bits && !!t.unsigned ||
        t.bits > bits && narrow(e.expr, bits));
  }
  if (e instanceof ConditionalExpr) {
    return narrow(e.whenTrue, bits) && narrow(e.whenFalse, bits);
  }
  return e.integer?.bits === bits && !e.integer.signed;
}

function shift(e: ExprNode, bits: number) {
  const value = low(e, bits);
  const s = value instanceof ConditionalExpr
    ? low(value.whenTrue, bits)
    : value;
  if (
    !(s instanceof BinaryExpr) || !["<<", ">>", ">>>"].includes(s.op) ||
    !s.integer || s.integer.bits < bits || s.floating
  ) return;
  if (s.op !== "<<" && s.integer.bits > bits && !narrow(s.left, bits)) return;
  const x = low(s.left, bits);
  if (!(x instanceof VarRefExpr) || (x.integer?.bits ?? bits) < bits) return;
  if (value instanceof ConditionalExpr) {
    const g = guard(value.condition, bits);
    if (
      !g || g.zero || !masked(s.right, bits) ||
      g.name !== count(s.right, bits)?.x.name ||
      !sameInput(value.whenFalse, x, bits)
    ) return;
  }
  return { x, amount: s.right, left: s.op === "<<" };
}
function pair(e: BinaryExpr, bits: number) {
  const a = shift(e.left, bits), b = shift(e.right, bits);
  if (!a || !b || a.left === b.left || a.x.name !== b.x.name) return;
  const [l, r] = a.left ? [a, b] : [b, a];
  const lc = literal(l.amount), rc = literal(r.amount);
  if (
    lc !== undefined && rc !== undefined && lc > 0n && rc > 0n &&
    lc + rc === BigInt(bits)
  ) {
    return { x: l.x, amount: l.amount, right: false };
  }
  const valid = (v: ExprNode) => {
    const y = low(v, bits);
    return masked(v, bits) ||
      y instanceof BinaryExpr && y.op === "-" &&
        literal(y.left) === BigInt(bits) && masked(y.right, bits);
  };
  // At least one count must be zero at residue zero. Two unmasked
  // complements can both be the full width and lose the input.
  if (
    !valid(l.amount) || !valid(r.amount) ||
    !masked(l.amount, bits) && !masked(r.amount, bits)
  ) return;
  const left = count(l.amount, bits), right = count(r.amount, bits);
  if (
    left && right && left.negative !== right.negative &&
    left.x.name === right.x.name
  ) {
    return { x: l.x, amount: left.x, right: left.negative };
  }
}

export function rotateValue(
  expr: ExprNode,
  bits: number,
): BinaryExpr | undefined {
  if (bits !== 32 && bits !== 64) return;
  const value = low(expr, bits);
  if (value instanceof ConditionalExpr) {
    const g = guard(value.condition, bits);
    if (!g) return;
    const rot = rotateValue(g.zero ? value.whenFalse : value.whenTrue, bits);
    if (
      rot && rot.right instanceof VarRefExpr && rot.right.name === g.name &&
      sameInput(g.zero ? value.whenTrue : value.whenFalse, rot.left, bits)
    ) return rot;
    return;
  }
  if (
    !(value instanceof BinaryExpr) || !value.integer ||
    value.integer.bits < bits || value.floating
  ) return;
  let match;
  if (value.op === "|") match = pair(value, bits);
  if (
    (value.op === "rol" || value.op === "ror") &&
    (value.integer.operandBits ?? value.integer.bits) === bits &&
    (value.integer.bits === bits || narrow(value.left, bits))
  ) {
    const x = low(value.left, bits), c = count(value.right, bits);
    if (x instanceof VarRefExpr && c) {
      match = { x, amount: c.x, right: (value.op === "ror") !== c.negative };
    }
  }
  if (!match) return;
  const result = new BinaryExpr(
    expr.addrRange,
    match.right ? Op.RotR : Op.RotL,
    match.x,
    match.amount,
    TypeInfo.integer(bits, false),
  );
  result.integer = integerSemantics(bits);
  return result;
}
export function recoverRotate(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
) {
  if (
    !someAst(
      fn.body,
      (e) => e instanceof BinaryExpr && ["<<", "rol", "ror"].includes(e.op),
    )
  ) return false;
  const e = integerLeaf(fn, types);
  if (!e) return false;
  const width = scalar(fn.signature.returnType)?.bits;
  if (width !== 64 && width !== 32) return false;
  const result = rotateValue(e, width) ??
    (width === 64 && narrow(e, 32) ? rotateValue(e, 32) : undefined);
  if (!result) return false;
  fn.body.statements = [new ReturnNode(fn.body.addrRange, result)];
  return true;
}
