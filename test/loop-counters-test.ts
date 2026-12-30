import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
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
import { recoverLoopCounters } from "../src/passes/LoopCounters.ts";

const r: [number, number] = [4, 8];
const v = () => new VarRefExpr(r, "count");
const c = (n: number) => new ConstExpr(r, n);
const block = (...s: AstNode[]) => new BlockNode(r, s);
const u32 = TypeInfo.integer(32, false);
for (
  const mode of [
    "plain",
    "observed",
    "escape",
    "live",
    "exit",
    "clobber",
    "reused",
    "shadow",
  ]
) {
  const decl = new VariableDeclNode(r, "count", u32);
  const init = new AssignmentNode(r, v(), c(0));
  const step = new AssignmentNode(
    r,
    v(),
    new BinaryExpr(r, BinaryOperator.Add, v(), c(1)),
  );
  const use = new ExprStmtNode(
    r,
    new CallExpr(
      r,
      "emit",
      mode === "observed"
        ? [v()]
        : mode === "escape"
        ? [new UnaryExpr(r, UnaryOperator.AddressOf, v())]
        : [],
    ),
  );
  const branch = new IfNode(
    r,
    new VarRefExpr(r, "flag"),
    block(use),
    block(...mode === "exit" ? [new ReturnNode(r, c(3))] : []),
  );
  const work = block(branch, step);
  if (mode === "reused") {
    work.statements.push(new AssignmentNode(r, v(), c(42)));
  }
  if (mode === "shadow") {
    work.statements.push(new VariableDeclNode(r, "count", u32));
  }
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new VarRefExpr(r, "more"),
    undefined,
    work,
  );
  const guard = new IfNode(
    r,
    new VarRefExpr(r, "error"),
    block(new ReturnNode(r, mode === "live" ? v() : c(1))),
    block(init, loop, new ReturnNode(r, v())),
  );
  const fn = new FunctionNode(r, "count_items", {
    name: "count_items",
    returnType: u32,
    parameters: [],
  }, block(decl, guard));
  recoverLoopCounters(fn, () => mode !== "clobber");
  const hoist = ["plain", "observed", "exit"].includes(mode);
  if (
    Boolean(decl.initializer) !== hoist ||
    guard.elseBlock!.statements.includes(init) === hoist ||
    (work.statements[0] === step) !== (mode === "plain")
  ) throw Error(mode + ": " + fn.toString());
}
