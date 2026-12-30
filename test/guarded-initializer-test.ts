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
import {
  recoverFlagDefaults,
  recoverGuardedInitializers,
} from "../src/structurer/GuardedInitializer.ts";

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

for (
  const mode of [
    "fresh",
    "alias",
    "prior",
    "guard",
    "body",
    "initialized",
    "different",
    "volatile",
    "global",
  ]
) {
  const int = TypeInfo.integer(32);
  const decl = new VariableDeclNode(
    r,
    "flag",
    mode === "volatile" ? new TypeInfo("volatile int32_t", 32) : int,
    mode === "initialized" ? v("x") : undefined,
  );
  const call = (value: VarRefExpr | UnaryExpr) =>
    new ExprStmtNode(r, new CallExpr(r, "use", [value]));
  const prep = call(
    mode === "alias"
      ? new UnaryExpr(r, UnaryOperator.AddressOf, v("flag"))
      : v(mode === "prior" ? "flag" : "x"),
  );
  const init = new ConstExpr(r, 0);
  const guard = new IfNode(
    r,
    v(mode === "guard" ? "flag" : "x"),
    new BlockNode(r, [
      call(v(mode === "body" ? "flag" : "x")),
      new AssignmentNode(r, v("flag"), new ConstExpr(r, 1)),
    ]),
    new BlockNode(r, [
      new AssignmentNode(r, v(mode === "different" ? "other" : "flag"), init),
    ]),
  );
  const fn = new FunctionNode(r, "check", {
    name: "check",
    parameters: [],
    returnType: int,
  }, new BlockNode(r, [...(mode === "global" ? [] : [decl]), prep, guard]));
  const before = fn.toString();
  recoverFlagDefaults(fn);
  if (
    mode === "fresh"
      ? decl.initializer !== init || guard.elseBlock ||
        guard.thenBlock.statements.length !== 2
      : fn.toString() !== before
  ) throw Error(mode + fn.toString());
}
