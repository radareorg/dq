import { recoverScaledPredicates } from "../src/passes/IntegerSelection.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  n = (x: number) => new ConstExpr(r, x);
const a = v("a"), b = v("b");
const op = (code: Op, x: ExprNode, y: ExprNode, signed = true) => {
  const result = new BinaryExpr(r, code, x, y);
  result.integer = integerSemantics(32, signed);
  return result;
};
const cond = (test: ExprNode, x: ExprNode, y: ExprNode) =>
  new ConditionalExpr(r, test, x, y);
function check(e: ExprNode, name?: string, volatile = false) {
  const t = TypeInfo.integer(32);
  const fn = new FunctionNode(r, "sample", {
    name: "sample",
    parameters: ["a", "b"].map((name) => ({
      name,
      type: volatile ? new TypeInfo("volatile int32_t", 32) : t,
    })),
    returnType: t,
  }, new BlockNode(r, [new ReturnNode(r, e)]));
  simplifyIntegerLocals(fn, () => false);
  const value = (fn.body.statements.at(-1) as ReturnNode).expr;
  if (
    (value instanceof CallExpr && value.callKind === "pure-intrinsic"
      ? value.func
      : undefined) !== name
  ) throw Error(fn.body.toString());
  return value;
}
const smaller = op(Op.Lt, a, b);
check(cond(smaller, a, b), "__min");
check(cond(smaller, b, a), "__max");
const unsigned = check(cond(op(Op.Ge, a, b, false), a, b), "__max");
if (!(unsigned instanceof CallExpr) || unsigned.integer?.signed !== false) {
  throw Error("unsigned");
}
check(cond(op(Op.Lt, a, n(0)), op(Op.Sub, n(0), a), a), "__abs");
const mask = op(Op.Sar, a, n(31));
check(op(Op.Sub, op(Op.Xor, a, mask), mask), "__abs");
check(
  op(Op.Xor, b, op(Op.And, op(Op.Xor, a, b), op(Op.Sub, n(0), smaller))),
  "__min",
);
check(cond(op(Op.Lt, a, n(-3)), n(-3), cond(smaller, a, b)), "__clamp");
check(cond(op(Op.Le, a, n(-3)), n(-3), cond(smaller, a, b)));
check(cond(op(Op.Lt, a, n(-3)), n(-3), cond(op(Op.Lt, a, b, false), a, b)));
check(cond(smaller, a, n(0)));
check(cond(smaller, a, b), undefined, true);
check(op(Op.Sub, op(Op.Xor, a, mask), op(Op.Sar, a, n(30))));
check(cond(smaller, op(Op.Sub, b, a), op(Op.Sub, a, b)), "__absdiff");
check(cond(smaller, op(Op.Sub, a, b), op(Op.Sub, b, a)));

for (
  const mode of [
    "direct",
    "inverse",
    "other",
    "branch",
    "overflow",
    "indirect",
    "volatile",
    "ordinary",
    "nonbit",
  ]
) {
  const t = mode === "volatile"
    ? new TypeInfo("volatile int32_t", 32)
    : TypeInfo.integer(32);
  const select = cond(
    new CallExpr(r, "check", []),
    n(mode === "inverse" ? 0 : mode === "nonbit" ? 2 : 1),
    n(mode === "inverse" ? 1 : 0),
  );
  const first = new AssignmentNode(r, v("tmp"), select);
  const second = new AssignmentNode(
    r,
    v("tmp"),
    op(
      Op.Add,
      op(
        Op.Mul,
        v(mode === "other" ? "x" : "tmp"),
        n(mode === "overflow" ? 2147483647 : 16),
      ),
      n(3),
    ),
  );
  second.indirectStore = mode === "indirect";
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: t },
    new BlockNode(r, [
      new VariableDeclNode(r, "tmp", t),
      first,
      second,
      ...(mode === "branch" ? [new GotoNode(r, 0)] : []),
    ]),
  );
  const before = fn.toString();
  recoverScaledPredicates(fn, (name) => name === "tmp" && mode !== "ordinary");
  if (mode === "direct" || mode === "inverse") {
    if (
      fn.body.statements.length !== 2 ||
      first.value.toString() !==
        (mode === "direct" ? "(check() ? 19 : 3)" : "(check() ? 3 : 19)")
    ) throw Error(fn.toString());
  } else if (fn.toString() !== before) throw Error(mode);
}

for (
  const mode of ["direct", "inverse", "reads old value", "not zero", "call"]
) {
  const test = mode === "call"
    ? new CallExpr(r, "check", [])
    : op(Op.Eq, v(mode === "reads old value" ? "tmp" : "x"), n(12));
  const inv = mode === "inverse";
  const body = new BlockNode(r, [
    new VariableDeclNode(r, "tmp", TypeInfo.integer(32)),
    new AssignmentNode(r, v("tmp"), n(mode === "not zero" ? 4 : 0)),
    new AssignmentNode(r, v("tmp"), cond(test, n(inv ? 0 : 1), n(inv ? 1 : 0))),
    new AssignmentNode(
      r,
      v("tmp"),
      op(Op.Add, op(Op.Mul, v("tmp"), n(5)), n(6)),
    ),
  ]);
  const fn = new FunctionNode(r, "choose", {
    name: "choose",
    parameters: [],
    returnType: TypeInfo.integer(32),
  }, body);
  recoverScaledPredicates(fn, () => true);
  const branch = body.statements[1];
  if (mode === "direct" || inv) {
    if (
      !(branch instanceof IfNode) || branch.condition !== test ||
      body.statements.length !== 2 ||
      branch.thenBlock.statements[0].toString() !==
        "tmp = " + (inv ? 6 : 11) + ";" ||
      branch.elseBlock?.statements[0].toString() !==
        "tmp = " + (inv ? 11 : 6) + ";"
    ) throw Error(mode + fn.toString());
  } else if (
    !(branch instanceof AssignmentNode) || body.statements.length !== 3
  ) throw Error(mode + fn.toString());
}
