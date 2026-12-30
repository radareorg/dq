import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverGuardedInitializers } from "../src/structurer/GuardedInitializer.ts";

const r: [number, number] = [0, 4],
  v = (name: string) => new VarRefExpr(r, name);
for (
  const mode of [
    "copy",
    "mutated",
    "alias",
    "read",
    "saved",
    "other",
    "nonzero",
    "global",
    "float",
    "else",
  ]
) {
  const int = TypeInfo.integer(64);
  const copy = new VariableDeclNode(
    r,
    "tmp",
    int,
    v(mode === "other" ? "y" : "x"),
  );
  const prep = mode === "mutated"
    ? new AssignmentNode(r, v("x"), v("y"))
    : new ExprStmtNode(
      r,
      new CallExpr(r, "prepare", [
        mode === "alias"
          ? new UnaryExpr(r, UnaryOperator.AddressOf, v("x"))
          : v(mode === "read" ? "tmp" : "y"),
      ]),
    );
  const test = new BinaryExpr(
    r,
    BinaryOperator.Ne,
    v("x"),
    new ConstExpr(r, mode === "nonzero" ? 1 : 0),
  );
  const call = new CallExpr(r, "duplicate", [
    v(mode === "saved" ? "tmp" : "x"),
  ]);
  const arm = new IfNode(
    r,
    test,
    new BlockNode(r, [new AssignmentNode(r, v("tmp"), call)]),
  );
  if (mode === "else") arm.elseBlock = new BlockNode(r, []);
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: mode === "global" ? [] : [{
      name: "x",
      type: mode === "float" ? new TypeInfo("double", 64) : int,
    }],
    returnType: int,
  }, new BlockNode(r, [copy, prep, arm]));
  const before = fn.toString();
  recoverGuardedInitializers(fn);
  const body = fn.body.statements, init = copy.initializer;
  if (
    mode === "copy"
      ? body.length !== 2 || body[0] !== prep || body[1] !== copy ||
        !(init instanceof ConditionalExpr) || init.condition !== test ||
        init.whenTrue !== call || init.whenFalse.toString() !== "0"
      : before !== fn.toString()
  ) throw Error(mode + fn.toString());
}
