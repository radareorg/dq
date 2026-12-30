import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { booleanSelection, isComparisonOperator } from "../ast/Condition.ts";
import {
  collectBranchTargets,
  forEachStatementList,
  localFacts,
  someAst,
} from "../ast/AstTraversal.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { integerSemantics, integerValue } from "../ir/IntegerSemantics.ts";
import { integerLeaf } from "./IntegerLeaf.ts";
import { literal, low, sameInput, scalar } from "./IntegerViews.ts";

function comparison(test: ExprNode) {
  if (
    !(test instanceof BinaryExpr) || test.floating ||
    !["<", "<=", ">", ">="].includes(test.op)
  ) return;
  if (test.integer) return test.integer;
  // Some lifters express the signed view as explicit operand casts.
  if (!(test.left instanceof CastExpr)) return;
  const type = scalar(test.left.toType);
  if (!type || type.bits < 32) return;
  const number = literal(test.right);
  const view = integerSemantics(type.bits, !type.unsigned);
  if (
    number !== undefined && integerValue(number, view) === number ||
    test.right instanceof CastExpr &&
      test.right.toType.name === test.left.toType.name
  ) return view;
}

function atom(e: ExprNode, bits: number, signed: boolean) {
  const value = low(e, bits);
  if (value instanceof VarRefExpr && (value.integer?.bits ?? bits) >= bits) {
    return value;
  }
  const n = literal(value);
  if (n !== undefined) {
    const k = integerValue(n, integerSemantics(bits, signed));
    return new ConstExpr(
      e.addrRange,
      Number.isSafeInteger(Number(k)) ? Number(k) : k,
      TypeInfo.integer(bits, signed),
    );
  }
}

function call(
  e: ExprNode,
  kind: string,
  bits: number,
  signed: boolean,
  ...args: ExprNode[]
) {
  const result = new CallExpr(
    e.addrRange,
    "__" + kind,
    args,
    TypeInfo.integer(bits, signed),
  );
  result.callKind = "pure-intrinsic";
  result.integer = integerSemantics(bits, signed);
  return result;
}
function negated(e: ExprNode, bits: number) {
  const value = low(e, bits);
  if ((value.integer?.bits ?? bits) < bits) return;
  if (value instanceof UnaryExpr && value.op === "-") return value.operand;
  if (
    value instanceof BinaryExpr && value.op === "-" &&
    literal(value.left) === 0n
  ) return value.right;
}
function difference(e: ExprNode, a: ExprNode, b: ExprNode, bits: number) {
  const neg = negated(e, bits);
  const sub = low(neg ?? e, bits);
  return sub instanceof BinaryExpr && sub.op === "-" &&
    (sub.integer?.bits ?? bits) >= bits &&
    sameInput(sub.left, neg ? b : a, bits) &&
    sameInput(sub.right, neg ? a : b, bits);
}

function select(e: ConditionalExpr, observed: number): CallExpr | undefined {
  const test = e.condition, type = comparison(test);
  if (
    !(test instanceof BinaryExpr) || !type || type.bits < observed ||
    ![8, 16, 32, 64].includes(type.bits)
  ) return;
  const { bits, signed } = type;
  const a = atom(test.left, bits, signed), b = atom(test.right, bits, signed);
  if (!a || !b) return;
  const less = test.op.startsWith("<");
  const yes = less ? e.whenTrue : e.whenFalse,
    no = less ? e.whenFalse : e.whenTrue;
  const same = (x: ExprNode, y: ExprNode) => sameInput(x, y, bits);
  if (same(yes, a) && same(no, b)) return call(e, "min", bits, signed, a, b);
  if (same(yes, b) && same(no, a)) return call(e, "max", bits, signed, a, b);
  if (signed) {
    const neg = negated(yes, bits);
    if (literal(b) === 0n && neg && same(neg, a) && same(no, a)) {
      return call(e, "abs", bits, false, a);
    }
    if (difference(yes, b, a, bits) && difference(no, a, b, bits)) {
      return call(e, "absdiff", bits, false, a, b);
    }
  }
  // Test the lower bound first, including when hi < lo. Equality must
  // continue to the upper test unless the bounds are proven ordered.
  const upper = low(no, bits);
  if (same(yes, b) && upper instanceof ConditionalExpr) {
    const min = select(upper, bits);
    if (
      min?.func !== "__min" || min.integer?.bits !== bits ||
      min.integer.signed !== signed
    ) return;
    const hi = min.args.find((x, i) => same(min.args[1 - i], a));
    if (!hi) return;
    const loN = literal(b), hiN = literal(hi);
    if (
      test.op !== "<" && test.op !== ">=" &&
      !(loN !== undefined && hiN !== undefined && loN <= hiN)
    ) return;
    return call(e, "clamp", bits, signed, a, b, hi);
  }
}

// A sign mask is either all zeros or all ones. The magnitude is a
// bit pattern, so abs(INT_MIN) wraps without signed C overflow.
function masked(e: BinaryExpr, bits: number) {
  const x = low(e.left, bits), y = low(e.right, bits);
  if ((e.integer?.bits ?? 0) < bits) return;
  if (
    x instanceof BinaryExpr && y instanceof BinaryExpr && y.op === "asr" &&
    (y.integer?.operandBits ?? y.integer?.bits) === bits &&
    literal(y.right) === BigInt(bits - 1) &&
    ((e.op === "-" && x.op === "^") || (e.op === "^" && x.op === "+")) &&
    (x.integer?.bits ?? 0) >= bits &&
    sameAstValue(low(x.right, bits), y, "storage") &&
    sameInput(x.left, y.left, bits)
  ) {
    const a = atom(x.left, bits, true);
    if (a) return call(e, "abs", bits, false, a);
  }
  // b ^ ((a ^ b) & -(a < b)) and its max counterpart.
  if (
    e.op !== "^" || !(y instanceof BinaryExpr) || y.op !== "&" ||
    (y.integer?.bits ?? 0) < bits
  ) return;
  const xor = low(y.left, bits), test = negated(y.right, bits);
  if (
    !(xor instanceof BinaryExpr) || xor.op !== "^" ||
    (xor.integer?.bits ?? 0) < bits ||
    !(test instanceof BinaryExpr) || comparison(test)?.bits !== bits
  ) return;
  const a = sameInput(xor.left, x, bits)
    ? xor.right
    : sameInput(xor.right, x, bits)
    ? xor.left
    : undefined;
  if (a) return select(new ConditionalExpr(e.addrRange, test, a, x), bits);
}

function byte(e: ExprNode, bits: number): ExprNode | undefined {
  const x = low(e, bits);
  if (x instanceof CastExpr && x.toType.name === "uint8_t") return x.expr;
  if (x instanceof BinaryExpr && x.op === "&" && literal(x.right) === 255n) {
    return x.left;
  }
}

function bytes(e: ExprNode, bits: number) {
  const sub = low(e, bits);
  if (
    !(sub instanceof BinaryExpr) || sub.op !== "-" ||
    (sub.integer?.bits ?? 0) < bits
  ) return;
  const a = byte(sub.left, bits), b = byte(sub.right, bits);
  if (a && b) return [a, b];
}

// The two extrema may reach byte loads through separate stack slots.
// Keep the byte masks visible even with compact C casts disabled.
function byteDifference(e: ExprNode, bits: number) {
  let pair = bytes(e, bits);
  if (e instanceof ConditionalExpr) {
    const a = bytes(e.whenTrue, bits), b = bytes(e.whenFalse, bits);
    if (a && b) {
      const x = low(a[0], 8), y = low(b[0], 8);
      const first = x instanceof ConditionalExpr && select(x, 8);
      const other = y instanceof ConditionalExpr && select(y, 8);
      if (first && other && sameAstValue(first, other, "copy")) {
        pair = [
          a[0],
          new ConditionalExpr(e.addrRange, e.condition, a[1], b[1]),
        ];
      }
    }
  }
  if (!pair) return;
  const terms = pair.map((value) => {
    const c = low(value, 8);
    const op = c instanceof ConditionalExpr && select(c, 8);
    if (!op || !["__min", "__max"].includes(op.func)) return;
    const mask = new BinaryExpr(
      value.addrRange,
      Op.And,
      op,
      new ConstExpr(value.addrRange, 255),
    );
    mask.integer = integerSemantics(bits);
    return mask;
  });
  if (!terms[0] || !terms[1]) return;
  const result = new BinaryExpr(e.addrRange, Op.Sub, terms[0], terms[1]);
  result.integer = integerSemantics(bits);
  return result;
}

function wordResult(e: ExprNode): boolean {
  if (e instanceof ConditionalExpr) {
    return wordResult(e.whenTrue) && wordResult(e.whenFalse);
  }
  if (e instanceof CastExpr) return e.toType.name === "uint32_t";
  const n = literal(e);
  return n !== undefined && n >= 0n && n <= 0xffffffffn;
}
export function recoverIntegerSelection(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
) {
  if (
    !someAst(fn.body, (e) =>
      e instanceof BinaryExpr &&
      (e.op === "asr" || ["<", "<=", ">", ">="].includes(e.op)))
  ) return false;
  const e = integerLeaf(fn, types);
  const width = scalar(fn.signature.returnType)?.bits;
  if (!e || !width || ![8, 16, 32, 64].includes(width)) return false;
  const bits = width === 64 && wordResult(e) ? 32 : width;
  const value = low(e, bits);
  let result: ExprNode | undefined;
  if (value instanceof ConditionalExpr) result = select(value, bits);
  if (value instanceof BinaryExpr) result = masked(value, bits);
  result ??= byteDifference(value, bits);
  if (!result) return false;
  if (bits !== width) {
    result = new CastExpr(e.addrRange, TypeInfo.integer(bits, false), result);
    result.integer = integerSemantics(bits);
  }
  fn.body.statements = [new ReturnNode(fn.body.addrRange, result)];
  return true;
}

// A comparison materialized as a bit and immediately scaled and biased
// selects two constants. Keep the comparison at its original evaluation
// point and require both values to fit every intermediate integer view.
export function recoverScaledPredicates(
  fn: FunctionNode,
  isRegister: (name: string) => boolean,
) {
  let facts: ReturnType<typeof localFacts> | undefined;
  let targets: Set<number> | undefined;
  forEachStatementList(fn.body, (list) => {
    for (let i = 1; i < list.length; i++) {
      const first = list[i - 1], second = list[i];
      if (
        !(first instanceof AssignmentNode) || first.indirectStore ||
        !(second instanceof AssignmentNode) || second.indirectStore ||
        !(first.target instanceof VarRefExpr) ||
        !(second.target instanceof VarRefExpr) ||
        first.target.name !== second.target.name ||
        !isRegister(first.target.name)
      ) continue;
      const bit = booleanSelection(first.value);
      const sum = second.value;
      if (
        !bit || !(sum instanceof BinaryExpr) || sum.op !== "+" || sum.address ||
        sum.floating ||
        !(sum.left instanceof BinaryExpr) || sum.left.op !== "*" ||
        sum.left.address || sum.left.floating ||
        !(sum.left.left instanceof VarRefExpr) ||
        sum.left.left.name !== first.target.name
      ) continue;
      const scale = literal(sum.left.right), bias = literal(sum.right);
      if (
        scale === undefined || bias === undefined || scale <= 0n || bias < 0n ||
        sum.right.address || sum.left.right.address ||
        sum.right instanceof ConstExpr &&
          (sum.right.literalKind || sum.right.doubleValue !== undefined) ||
        sum.left.right instanceof ConstExpr &&
          (sum.left.right.literalKind ||
            sum.left.right.doubleValue !== undefined)
      ) continue;
      facts ??= localFacts(fn.body);
      const name = first.target.name;
      const decl = facts.declarations.get(name);
      const type = scalar(decl?.typeInfo);
      if (
        !type || type.category === "boolean" || facts.addressTaken.has(name)
      ) continue;
      const bits = Math.min(
        32,
        type.bits,
        sum.integer?.bits ?? 32,
        sum.left.integer?.bits ?? 32,
      );
      if (bits < 2 || scale + bias >= 1n << BigInt(bits - 1)) continue;
      // An independent edge could have supplied a different multiplicand.
      targets ??= collectBranchTargets(fn.body.statements);
      if (targets.size) continue;
      const high = new ConstExpr(
        second.addrRange,
        Number(scale + bias),
        sum.typeInfo,
      );
      const low = new ConstExpr(second.addrRange, Number(bias), sum.typeInfo);
      // A preclear followed by a low-byte predicate and a scale defines
      // the full register in both cases. Show the two definitions directly
      // and discard the preclear only if the comparison cannot observe it.
      const clear = list[i - 2];
      if (
        clear instanceof AssignmentNode && !clear.indirectStore &&
        clear.target instanceof VarRefExpr && clear.target.name === name &&
        clear.value instanceof ConstExpr && literal(clear.value) === 0n &&
        bit.condition instanceof BinaryExpr &&
        isComparisonOperator(bit.condition.op) &&
        !someAst(
          bit.condition,
          (n) =>
            n instanceof CallExpr || n instanceof VarRefExpr && n.name === name,
        )
      ) {
        const arm = (value: ConstExpr, target: VarRefExpr) =>
          new BlockNode(second.addrRange, [
            new AssignmentNode(second.addrRange, target, value),
          ]);
        list.splice(
          i - 2,
          3,
          new IfNode(
            first.addrRange,
            bit.condition,
            arm(bit.negated ? low : high, first.target),
            arm(bit.negated ? high : low, second.target),
          ),
        );
        i -= 2;
        continue;
      }
      first.value = new ConditionalExpr(
        first.addrRange,
        bit.condition,
        bit.negated ? low : high,
        bit.negated ? high : low,
        sum.typeInfo,
      );
      first.addrRange = [
        Math.min(first.addrRange[0], second.addrRange[0]),
        Math.max(first.addrRange[1], second.addrRange[1]),
      ];
      list.splice(i--, 1);
    }
  });
}
