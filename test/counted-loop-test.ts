import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverCountedLoops } from "../src/structurer/CountedLoop.ts";
const range: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(range, s),
  n = (x: number) => new ConstExpr(range, x);
for (
  const mode of [
    "direct",
    "copy",
    "step",
    "read",
    "write",
    "escape",
    "narrow",
    "continue",
    "different",
  ]
) {
  const int = TypeInfo.integer(32);
  const loop = new LoopNode(
    range,
    LoopType.DoWhile,
    undefined,
    new BinaryExpr(
      range,
      BinaryOperator.Ne,
      v(mode === "direct" ? "count" : "saved"),
      v("i"),
    ),
  );
  loop.body.statements = [
    new AssignmentNode(
      range,
      v("i"),
      new BinaryExpr(
        range,
        BinaryOperator.Add,
        v("i"),
        n(mode === "step" ? 2 : 1),
      ),
    ),
    new ExprStmtNode(
      range,
      new CallExpr(range, "work", mode === "read" ? [v("i")] : []),
    ),
  ];
  if (mode === "continue") loop.body.statements.push(new ContinueNode(range));
  if (mode === "write") {
    loop.body.statements.push(new AssignmentNode(range, v("saved"), n(4)));
  }
  const guard = new IfNode(
    range,
    new BinaryExpr(range, BinaryOperator.Gt, v("count"), n(0)),
    new BlockNode(range, [new AssignmentNode(range, v("i"), n(0)), loop]),
  );
  const fn = new FunctionNode(
    range,
    "test",
    {
      name: "test",
      parameters: [{ name: "count", type: int }],
      returnType: int,
    },
    new BlockNode(range, [
      new VariableDeclNode(
        range,
        "i",
        mode === "narrow" ? TypeInfo.integer(16) : int,
      ),
      new VariableDeclNode(
        range,
        "saved",
        int,
        v(mode === "different" ? "other" : "count"),
      ),
      guard,
    ]),
  );
  if (mode === "escape") {
    fn.body.statements.push(
      new ExprStmtNode(range, new CallExpr(range, "consume", [v("i")])),
    );
  }
  recoverCountedLoops(fn);
  const expected = ["direct", "copy"].includes(mode);
  if (
    (loop.loopType === LoopType.For) !== expected ||
    (expected &&
      (loop.condition?.toString() !== "(i < count)" ||
        loop.body.statements.length !== 1 || !loop.iter))
  ) throw Error(mode + fn.toString());
}
