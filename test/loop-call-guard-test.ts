import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverLoopCallGuards } from "../src/structurer/LoopCallGuard.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  int = TypeInfo.integer(32);
for (
  const mode of [
    "chain",
    "nested",
    "pretest",
    "label",
    "alias",
    "previous",
    "else",
    "unrelated",
    "nonlocal",
    "partial",
  ]
) {
  const loop = new LoopNode(r, LoopType.While, undefined, new ConstExpr(r, 1));
  if (mode === "pretest") loop.condition = new CallExpr(r, "available", []);
  const stop = new BreakNode(r);
  if (mode === "label") stop.loopLabel = "outer";
  const guard = new IfNode(
    r,
    new BinaryExpr(
      r,
      BinaryOperator.Eq,
      new CastExpr(r, int, v(mode === "unrelated" ? "arg" : "c")),
      new ConstExpr(r, -1),
    ),
    new BlockNode(r, [stop]),
  );
  if (mode === "else") guard.elseBlock = new BlockNode(r, []);
  const tail = new ExprStmtNode(r, new CallExpr(r, "emit", [v("c")]));
  loop.body.statements = [
    new AssignmentNode(r, v("tmp"), v("arg")),
    new AssignmentNode(
      r,
      v("tmp"),
      new CallExpr(r, "next", [v(mode === "previous" ? "tmp" : "arg")]),
    ),
    new AssignmentNode(r, v("c"), v("tmp")),
    guard,
    new AssignmentNode(r, v("tmp"), new CallExpr(r, "reject", [v("c")])),
    new IfNode(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Ne,
        v(mode === "partial" ? "arg" : "tmp"),
        new ConstExpr(r, 0),
      ),
      new BlockNode(r, [new BreakNode(r)]),
    ),
    tail,
  ];
  const fn = new FunctionNode(
    r,
    "scan",
    { name: "scan", parameters: [], returnType: int },
    new BlockNode(r, [
      new VariableDeclNode(r, "tmp", int),
      new VariableDeclNode(r, "arg", int, new ConstExpr(r, 42)),
      ...(mode === "nonlocal" ? [] : [new VariableDeclNode(r, "c", int)]),
      ...(mode === "alias"
        ? [
          new ExprStmtNode(
            r,
            new CallExpr(r, "escape", [
              new UnaryExpr(r, UnaryOperator.AddressOf, v("tmp")),
            ]),
          ),
        ]
        : []),
      mode === "nested"
        ? new IfNode(r, v("arg"), new BlockNode(r, [loop]))
        : loop,
      new ReturnNode(r, v("c")),
    ]),
  );
  const before = fn.toString();
  recoverLoopCallGuards(fn);
  const code = new CCodeGenerator().generateFunction(fn);
  if (mode === "pretest") {
    if (
      !/while .*available\(\).*&&.*next\(arg\).*&&.*reject\(c\)/.test(code) ||
      code.split("available(").length !== 2 || loop.body.statements[0] !== tail
    ) throw Error(code);
  } else if (mode === "chain" || mode === "nested") {
    if (
      !/while .*c = \(tmp = next\(arg\)\).*!=.*&&.*tmp = reject\(c\).*==/.test(
        code,
      ) || loop.body.statements[0] !== tail ||
      code.split("next(").length !== 2 || code.split("reject(").length !== 2
    ) throw Error(code);
  } else if (
    mode === "partial"
      ? loop.body.statements.length !== 3
      : before !== fn.toString()
  ) throw Error(mode + code);
}
