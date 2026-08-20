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

// Doubly-nested forward skips:
//   if (a <= b) goto 0x3020;        if (a > b) {
//   if (c <= d) goto 0x3018;            if (c > d) {
//   printf("deep");             ->          printf("deep");
//   printf("outer");                    }
//   0x3020: return 0                    printf("outer");
//                                   }
//                                   return 0;
const skipIf = (
  addr: number,
  target: number,
  lhs: string,
  rhs: string,
): IfNode =>
  new IfNode(
    [addr, addr + 4],
    new BinaryExpr(
      [addr, addr + 4],
      BinaryOperator.Le,
      new VarRefExpr([0, 0], lhs),
      new VarRefExpr([0, 0], rhs),
    ),
    new BlockNode([addr, addr + 4], [new GotoNode([addr, addr + 4], target)]),
  );
const printfStmt = (addr: number, text: string): ExprStmtNode =>
  new ExprStmtNode(
    [addr, addr + 4],
    new CallExpr([addr, addr + 4], "printf", [new ConstExpr([0, 0], text)]),
  );
const nested = [
  skipIf(0x3000, 0x3020, "a", "b"),
  skipIf(0x3004, 0x3018, "c", "d"),
  printfStmt(0x3008, "deep\n"),
  printfStmt(0x3018, "outer\n"),
  new ReturnNode([0x3020, 0x3024], new ConstExpr([0, 0], 0)),
];
const nestedSynth = new IfElseSynthesizer();
while (nestedSynth.synthesizeForwardBranches(nested)) {
  // fixpoint, as the structurer driver iterates
}
const outerIf = nested[0] as IfNode;
assert(
  "nested forward skips structure the outer if",
  nested.length === 2 && outerIf.kind === AstKind.If &&
    (outerIf.condition as BinaryExpr).op === BinaryOperator.Gt &&
    nested[1].kind === AstKind.Return,
);
const innerIf = outerIf.thenBlock.statements[0] as IfNode;
assert(
  "inner skip becomes an if nested inside the outer then-block",
  outerIf.thenBlock.statements.length === 2 &&
    innerIf.kind === AstKind.If &&
    (innerIf.condition as BinaryExpr).op === BinaryOperator.Gt &&
    innerIf.thenBlock.statements.length === 1 &&
    innerIf.thenBlock.statements[0].kind === AstKind.ExprStmt,
);
assert(
  "inner join statement stays in the outer body after the inner if",
  outerIf.thenBlock.statements[1].kind === AstKind.ExprStmt,
);

// The production structurer calls synthesizeForwardBranches exactly once (not
// to an external fixpoint). Forming the outer if moves the inner skips into a
// fresh then-block; a single call must recurse into that block and structure
// them too, otherwise nested guard clauses survive as gotos.
const singlePass = [
  skipIf(0x4000, 0x4020, "a", "b"),
  skipIf(0x4004, 0x4018, "c", "d"),
  printfStmt(0x4008, "deep\n"),
  printfStmt(0x4018, "outer\n"),
  new ReturnNode([0x4020, 0x4024], new ConstExpr([0, 0], 0)),
];
new IfElseSynthesizer().synthesizeForwardBranches(singlePass);
const singleOuter = singlePass[0] as IfNode;
assert(
  "a single forward-branch pass structures nested skips (no leftover goto)",
  singlePass.length === 2 && singleOuter.kind === AstKind.If &&
    singleOuter.thenBlock.statements[0].kind === AstKind.If &&
    (singleOuter.thenBlock.statements[0] as IfNode).thenBlock.statements[0]
        .kind === AstKind.ExprStmt,
);
