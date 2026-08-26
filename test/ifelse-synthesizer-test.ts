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
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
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

// A long basic block can start closer to the preceding block's branch than
// to its own terminator. Diamond recovery must use the branch contained by
// the CFG block rather than selecting an instruction by address proximity.
{
  const diamond = new IRFunction("long_block", 0x1ff0, TypeInfo.integer(32));
  const entry = diamond.createBlock(0x1ff0);
  const decision = diamond.createBlock(0x2000);
  const thenBlock = diamond.createBlock(0x2040);
  const elseBlock = diamond.createBlock(0x2050);
  const join = diamond.createBlock(0x2060);
  const branch = (
    addr: number,
    value: string,
    jump: number,
    fail: number,
  ): IRInstruction => {
    const inst = new IRInstruction(addr, addr + 2, IROpcode.CJmp, []);
    (inst as any).jump = jump;
    (inst as any).fail = fail;
    (inst as any).cilCondition = new BinaryExpr(
      [addr, addr + 2],
      BinaryOperator.Ne,
      new VarRefExpr([addr, addr + 2], value),
      new ConstExpr([addr, addr + 2], 0),
    );
    return inst;
  };
  const precedingBranch = branch(0x1ffc, "wrong", 0x2000, 0x2000);
  const actualBranch = branch(0x2030, "actual", 0x2040, 0x2050);
  entry.addInstruction(precedingBranch);
  decision.addInstruction(actualBranch);
  entry.addSuccessor(decision);
  decision.addSuccessor(thenBlock);
  decision.addSuccessor(elseBlock);
  thenBlock.addSuccessor(join);
  elseBlock.addSuccessor(join);

  const rawBranch = new IfNode(
    [0x2030, 0x2032],
    (actualBranch as any).cilCondition,
    new BlockNode([0x2030, 0x2032], [
      new GotoNode([0x2030, 0x2032], 0x2040),
    ]),
  );
  const body: any[] = [
    rawBranch,
    new ExprStmtNode(
      [0x2040, 0x2044],
      new CallExpr([0x2040, 0x2044], "then", []),
    ),
    new ExprStmtNode(
      [0x2050, 0x2054],
      new CallExpr([0x2050, 0x2054], "else", []),
    ),
  ];
  const changed = new IfElseSynthesizer().synthesizeFromCfgDiamonds(
    body,
    diamond,
    [precedingBranch, actualBranch],
    () => undefined,
  );
  const result = body[0] as IfNode;
  assert(
    "CFG diamonds use their containing block's branch condition",
    changed && body.length === 1 && result instanceof IfNode &&
      (result.condition as BinaryExpr).left instanceof VarRefExpr &&
      ((result.condition as BinaryExpr).left as VarRefExpr).name === "actual",
  );
}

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

// A goto nested in an inner conditional may target a terminal statement in
// the enclosing block. Inline that one-statement tail so the branch becomes a
// structured early return rather than requiring a label in the outer block.
const nestedTail = [
  new IfNode(
    [0x5000, 0x5040],
    new VarRefExpr([0, 0], "outer"),
    new BlockNode([0x5004, 0x5040], [
      new IfNode(
        [0x5010, 0x5014],
        new VarRefExpr([0, 0], "inner"),
        new BlockNode([0x5010, 0x5014], [
          new GotoNode([0x5010, 0x5014], 0x5030),
        ]),
      ),
      new ReturnNode([0x5030, 0x5034], new ConstExpr([0, 0], 0)),
    ]),
  ),
];
const nestedTailChanged = new IfElseSynthesizer().inlineReturnRegions(
  nestedTail,
  1,
);
const nestedOuter = nestedTail[0] as IfNode;
const nestedInner = nestedOuter.thenBlock.statements[0] as IfNode;
assert(
  "one-statement return target is inlined across nested blocks",
  nestedTailChanged &&
    nestedInner.thenBlock.statements.length === 1 &&
    nestedInner.thenBlock.statements[0].kind === AstKind.Return &&
    nestedOuter.thenBlock.statements[1].kind === AstKind.Return,
);

// The configured limit counts the whole duplicated tail, including return.
const limitedTail = [
  new GotoNode([0x6000, 0x6004], 0x6010),
  printfStmt(0x6010, "tail\n"),
  new ReturnNode([0x6014, 0x6018], new ConstExpr([0, 0], 0)),
];
const limitedSynth = new IfElseSynthesizer();
assert(
  "goto target larger than the inline limit is preserved",
  !limitedSynth.inlineReturnRegions(limitedTail, 1) &&
    limitedTail[0].kind === AstKind.Goto,
);
assert(
  "raising the goto inline limit duplicates the terminal tail",
  limitedSynth.inlineReturnRegions(limitedTail, 2) &&
    limitedTail.length === 2 &&
    limitedTail[0].kind === AstKind.ExprStmt &&
    limitedTail[1].kind === AstKind.Return,
);
