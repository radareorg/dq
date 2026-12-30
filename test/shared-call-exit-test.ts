import { Structurer } from "../src/analysis/Structurer.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  type AstNode,
  BlockNode,
  CallExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";

// A cold path laid out after the common tail jumps back to that tail.
// The skip branch reaches the same call without either warm or cold work.
const fn = new IRFunction("emit", 0, TypeInfo.integer(32));
const add = (block: number, opcode: IROpcode, node: AstNode) => {
  const inst = new IRInstruction(...node.addrRange, opcode);
  inst.sourceStatement = node;
  fn.addInstruction(inst, block);
  return inst;
};
function guard(at: number, target: number) {
  const range: [number, number] = [at, at + 4];
  const jump = new GotoNode(range, target);
  const inst = add(
    at,
    IROpcode.CJmp,
    new IfNode(
      range,
      new VarRefExpr(range, "test" + at),
      new BlockNode(range, [jump]),
    ),
  );
  inst.jump = target;
  inst.fail = at + 4;
}
guard(0, 12);
guard(4, 16);
add(
  8,
  IROpcode.Call,
  new ExprStmtNode([8, 12], new CallExpr([8, 12], "fast", [])),
);
add(
  12,
  IROpcode.Jmp,
  new ReturnNode([12, 16], new CallExpr([12, 16], "finish", [])),
);
add(
  16,
  IROpcode.Call,
  new ExprStmtNode([16, 20], new CallExpr([16, 20], "slow", [])),
);
add(16, IROpcode.Jmp, new GotoNode([20, 24], 12)).jump = 12;
for (const [a, b] of [[0, 12], [0, 4], [4, 16], [4, 8], [8, 12], [16, 12]]) {
  fn.addEdge(a, b);
}
const body = new Structurer(undefined, { sourceLanguage: "c" }).structure(
  fn,
  undefined,
  [],
  new ArchModel(),
).body;
const text = body.toString();
if (
  !(body.statements.at(-1) instanceof ReturnNode) || text.includes("goto") ||
  ["fast", "slow", "finish"].some((name) => text.split(name + "(").length !== 2)
) throw Error(text);
