// test/ifelse-synthesizer-test.ts
// Focused tests for fact-gated if/else synthesis.

import { IfElseSynthesizer } from "../src/structurer/IfElseSynthesizer.ts";
import {
  AstKind,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const fn = new IRFunction("no_branch", 0x1000, TypeInfo.integer(32));
const block = fn.createBlock(0x1000);
block.endAddr = 0x1010;

const stmts = [
  new ExprStmtNode(
    [0x1000, 0x1004],
    new CallExpr([0x1000, 0x1004], "printf", [
      new ConstExpr([0, 0], "One\n"),
    ]),
  ),
  new ExprStmtNode(
    [0x1008, 0x100c],
    new CallExpr([0x1008, 0x100c], "printf", [
      new ConstExpr([0, 0], "Two\n"),
    ]),
  ),
];

const synthesized = new IfElseSynthesizer().synthesizeFromCfgDiamonds(
  stmts,
  fn,
  [],
  () => undefined,
);

assert(
  "two printf calls without CFG branch do not synthesize if",
  !synthesized,
);
assert(
  "printf statements are preserved without branch evidence",
  stmts.length === 2 && stmts.every((stmt) => stmt.kind === AstKind.ExprStmt),
);

const forward = [
  new IfNode(
    [0x2000, 0x2004],
    new BinaryExpr(
      [0x2000, 0x2004],
      BinaryOperator.Le,
      new VarRefExpr([0, 0], "left"),
      new VarRefExpr([0, 0], "right"),
    ),
    new BlockNode([0x2000, 0x2004], [
      new GotoNode([0x2000, 0x2004], 0x2010),
    ]),
  ),
  new ReturnNode([0x2004, 0x2008], new ConstExpr([0, 0], 1)),
  new ReturnNode([0x2010, 0x2014], new ConstExpr([0, 0], 0)),
];
const forwardSynthesized = new IfElseSynthesizer()
  .synthesizeForwardBranches(forward);
const earlyReturn = forward[0] as IfNode;
assert("forward conditional skip is structured", forwardSynthesized);
assert(
  "forward skip condition is inverted around the skipped return",
  forward.length === 2 && earlyReturn.kind === AstKind.If &&
    (earlyReturn.condition as BinaryExpr).op === BinaryOperator.Gt &&
    earlyReturn.thenBlock.statements[0].kind === AstKind.Return,
);
