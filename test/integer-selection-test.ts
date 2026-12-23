import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  ReturnNode,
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
