import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";

function sample(mode: string, bits = 32) {
  const r: [number, number] = [0, 4],
    v = (name: string) => new VarRefExpr(r, name),
    n = (x: number) => new ConstExpr(r, x);
  const t = TypeInfo.integer(bits, false);
  const dec = new BinaryExpr(r, Op.Sub, v("x"), n(mode === "step" ? 2 : 1));
  const clear = new AssignmentNode(
    r,
    v("x"),
    new BinaryExpr(r, Op.And, dec, v("x")),
  );
  const inc = new AssignmentNode(
    r,
    v("c"),
    new BinaryExpr(r, Op.Add, v("c"), n(1)),
  );
  const test = new BinaryExpr(r, Op.Ne, v("x"), n(0));
  const loop = new LoopNode(
    r,
    mode === "post" || mode === "guard" || mode === "wrong"
      ? LoopType.DoWhile
      : LoopType.While,
    undefined,
    test,
    undefined,
    new BlockNode(r, [inc, clear]),
  );
  if (mode === "effect") loop.body.statements.push(inc);
  const list: AstNode[] = [
    new VariableDeclNode(r, "c", t, n(mode === "initial" ? 1 : 0)),
  ];
  if (mode === "guard" || mode === "wrong") {
    list.push(
      new IfNode(
        r,
        new BinaryExpr(r, Op.Eq, v(mode === "wrong" ? "y" : "x"), n(0)),
        new BlockNode(r, [new ReturnNode(r, n(0))]),
      ),
    );
  }
  list.push(loop, new ReturnNode(r, v(mode === "exit" ? "x" : "c")));
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: ["x", "y"].map((name) => ({ name, type: t })),
    returnType: t,
  }, new BlockNode(r, list));
  simplifyIntegerLocals(fn, () => false);
  return fn.body.toString().includes("popcnt");
}
for (const bits of [32, 64]) {
  for (const mode of ["pre", "guard"]) {
    if (!sample(mode, bits)) throw Error(mode);
  }
  for (const mode of ["post", "wrong", "step", "effect", "initial", "exit"]) {
    if (sample(mode, bits)) throw Error(mode);
  }
}
