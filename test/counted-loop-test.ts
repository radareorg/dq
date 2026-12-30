import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  recoverCountedLoops,
  recoverRetryCount,
} from "../src/structurer/CountedLoop.ts";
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

for (
  const mode of [
    "retry",
    "overwrite",
    "other",
    "wrong width",
    "after",
    "labeled",
    "value",
  ]
) {
  const block = (...nodes: BlockNode["statements"]) =>
    new BlockNode(range, nodes);
  const copy = new VariableDeclNode(
    range,
    "left",
    TypeInfo.integer(64),
    v(mode === "other" ? "m" : "n"),
  );
  copy.weakType = true;
  const eq = v("n"), ne = v("left");
  eq.integer = integerSemantics(mode === "wrong width" ? 32 : 64);
  ne.integer = integerSemantics(64);
  const guard = new IfNode(
    range,
    new BinaryExpr(range, BinaryOperator.Eq, eq, n(0)),
    block(new ReturnNode(range, mode === "value" ? n(1) : undefined)),
  );
  const exit = new BreakNode(range);
  if (mode === "labeled") exit.loopLabel = "outer";
  const branch = new IfNode(
    range,
    new BinaryExpr(range, BinaryOperator.Ne, ne, n(0)),
    block(new ContinueNode(range)),
    block(exit),
  );
  const sub = new BinaryExpr(range, BinaryOperator.Sub, v("left"), n(1));
  sub.integer = integerSemantics(64);
  const retry = new IfNode(
    range,
    v("refilled"),
    block(new ContinueNode(range)),
    block(new ReturnNode(range)),
  );
  const work = new IfNode(
    range,
    v("more"),
    block(retry),
    block(new AssignmentNode(range, v("left"), sub), branch),
  );
  const loop = new LoopNode(
    range,
    LoopType.While,
    undefined,
    n(1),
    undefined,
    block(work),
  );
  const body = block(copy, guard, loop);
  if (mode === "overwrite") {
    work.thenBlock.statements.unshift(
      new AssignmentNode(range, v("left"), n(0)),
    );
  }
  if (mode === "after") body.statements.push(new ReturnNode(range));
  const fn = new FunctionNode(range, "consume", {
    name: "consume",
    parameters: [{ name: "n", type: TypeInfo.integer(64) }],
    returnType: new TypeInfo("void", 0),
  }, body);
  const before = fn.toString();
  recoverRetryCount(fn);
  if (mode === "retry") {
    if (
      loop.condition !== branch.condition || body.statements.includes(guard) ||
      work.elseBlock!.statements.includes(branch) || retry.elseBlock ||
      !(retry.thenBlock.statements[0] instanceof BreakNode)
    ) throw Error(fn.toString());
  } else if (fn.toString() !== before) throw Error(mode);
}
