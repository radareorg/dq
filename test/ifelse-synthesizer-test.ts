// test/ifelse-synthesizer-test.ts
// Focused tests for fact-gated if/else synthesis.

import { GotoLabeler } from "../src/structurer/GotoLabeler.ts";
import { IfElseSynthesizer } from "../src/structurer/IfElseSynthesizer.ts";
import {
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  ThrowNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function unexpectedOperand(): never {
  throw new Error("this CFG has no machine operand to map");
}

{
  const first = new BlockNode([0x200, 0x204], [
    new GotoNode([0x200, 0x204], 0x110),
  ]);
  const second = new BlockNode([0x124, 0x128], [
    new GotoNode([0x124, 0x128], 0x200),
  ]);
  const statements = [
    new IfNode([0x100, 0x104], new ConstExpr([0, 0], 1), first),
    new ExprStmtNode([0x110, 0x114], new CallExpr([0x110, 0x114], "f", [])),
    new IfNode([0x120, 0x124], new ConstExpr([0, 0], 1), second),
    new ReturnNode([0x204, 0x208]),
  ];
  new IfElseSynthesizer().dropFallthroughGotos(statements);
  assert(
    "fallthrough lookup rechecks a landing removed earlier in the walk",
    first.statements.length === 0 && second.statements.length === 0,
  );
}

{
  const first = new AssignmentNode(
    [0x80, 0x84],
    new VarRefExpr([0x80, 0x84], "counter"),
    new ConstExpr([0x80, 0x84], 7),
  );
  const second = new IfNode(
    [0x80, 0x84],
    new VarRefExpr([0x80, 0x84], "counter"),
    new BlockNode([0x80, 0x84], []),
  );
  const statements = [
    new GotoNode([0x100, 0x104], 0x80),
    new ReturnNode([0x104, 0x108]),
    first,
    second,
    new ReturnNode([0x84, 0x88]),
    new GotoNode([0x90, 0x94], 0x84),
  ];
  new IfElseSynthesizer().inlineReturnRegions(statements);
  assert(
    "ambiguous ordered effects at a jump target remain reachable after tail inlining",
    statements.includes(first) && statements.includes(second),
  );
}

const fn = new IRFunction("no_branch", 0x1000, TypeInfo.integer(32));

{
  const conditional = new IfNode(
    [0x80, 0x84],
    new VarRefExpr([0x80, 0x84], "flag"),
    new BlockNode([0x80, 0x84], [new GotoNode([0x80, 0x84], 0xa0)]),
    new BlockNode([0x80, 0x84], [new GotoNode([0x80, 0x84], 0xb0)]),
  );
  const statements = [
    new GotoNode([0x70, 0x74], 0x80),
    conditional,
    new ReturnNode([0xa0, 0xa4], new ConstExpr([0xa0, 0xa4], 1)),
    new ReturnNode([0xb0, 0xb4], new ConstExpr([0xb0, 0xb4], 2)),
  ];
  new IfElseSynthesizer().inlineReturnRegions(statements, 1);
  assert(
    "inlined branch arms retain their instruction owner without duplicate entry labels",
    !conditional.thenBlock.statements.some((s) => s instanceof LabelNode) &&
      !conditional.elseBlock!.statements.some((s) => s instanceof LabelNode),
  );
}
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
  unexpectedOperand,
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
    inst.jump = jump;
    inst.fail = fail;
    inst.sourceCondition = new BinaryExpr(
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
    actualBranch.sourceCondition!,
    new BlockNode([0x2030, 0x2032], [
      new GotoNode([0x2030, 0x2032], 0x2040),
    ]),
  );
  const body: AstNode[] = [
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
    unexpectedOperand,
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

{
  const unaryForward: AstNode[] = [
    new IfNode(
      [0x2400, 0x2404],
      new UnaryExpr(
        [0x2400, 0x2404],
        UnaryOperator.LogicalNot,
        new VarRefExpr([0x2400, 0x2404], "condition"),
      ),
      new BlockNode([0x2400, 0x2404], [
        new GotoNode([0x2400, 0x2404], 0x2410),
      ]),
    ),
    new ExprStmtNode(
      [0x2404, 0x2408],
      new CallExpr([0x2404, 0x2408], "printf", [
        new ConstExpr([0, 0], "body\n"),
      ]),
    ),
    new ReturnNode([0x2410, 0x2414], new ConstExpr([0, 0], 0)),
  ];
  const changed = new IfElseSynthesizer().synthesizeForwardBranches(
    unaryForward,
    true,
  );
  assert(
    "negated boolean forward skip becomes a positive if",
    changed && unaryForward.length === 2 &&
      (unaryForward[0] as IfNode).condition instanceof VarRefExpr &&
      ((unaryForward[0] as IfNode).condition as VarRefExpr).name ===
        "condition" &&
      (unaryForward[0] as IfNode).thenBlock.statements[0].kind ===
        AstKind.ExprStmt,
  );
}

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
  op = BinaryOperator.Le,
): IfNode =>
  new IfNode(
    [addr, addr + 4],
    new BinaryExpr(
      [addr, addr + 4],
      op,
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
const strictForward = [
  skipIf(
    0x2200,
    0x2210,
    "value",
    "sentinel",
    BinaryOperator.StrictEq,
  ),
  printfStmt(0x2204, "present\n"),
  new ReturnNode([0x2210, 0x2214], new ConstExpr([0, 0], 0)),
];
new IfElseSynthesizer().synthesizeForwardBranches(strictForward);
assert(
  "strict equality forward skip preserves strict inverse semantics",
  strictForward.length === 2 && strictForward[0].kind === AstKind.If &&
    ((strictForward[0] as IfNode).condition as BinaryExpr).op ===
      BinaryOperator.StrictNe,
);
const missingElse = [
  new IfNode(
    [0x2280, 0x2288],
    new VarRefExpr([0, 0], "condition"),
    new BlockNode([0x2280, 0x2288], [
      printfStmt(0x2280, "then\n"),
      new GotoNode([0x2284, 0x2288], 0x2298),
    ]),
  ),
  printfStmt(0x2288, "else\n"),
  new ReturnNode([0x2298, 0x229c], new ConstExpr([0, 0], 0)),
];
new IfElseSynthesizer().synthesizeForwardBranches(missingElse);
assert(
  "an arm-ending join goto recovers its fallthrough else block",
  missingElse.length === 2 && missingElse[0].kind === AstKind.If &&
    (missingElse[0] as IfNode).thenBlock.statements.length === 1 &&
    (missingElse[0] as IfNode).elseBlock?.statements.length === 1,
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

// A branch nested in an if-arm can skip the rest of that arm and land at the
// enclosing if's continuation. The target is outside the child statement
// list, so it must become a guard around the arm suffix rather than survive as
// a source-level goto. Multiple guards may share the same continuation.
const escapingArm = [
  new IfNode(
    [0x4800, 0x4830],
    new VarRefExpr([0x4800, 0x4804], "outer"),
    new BlockNode([0x4804, 0x4830], [
      printfStmt(0x4804, "prefix\n"),
      skipIf(0x4808, 0x4840, "a", "b"),
      printfStmt(0x480c, "middle\n"),
      skipIf(0x4810, 0x4840, "c", "d"),
      printfStmt(0x4814, "suffix\n"),
    ]),
  ),
  new ReturnNode([0x4840, 0x4844], new ConstExpr([0, 0], 0)),
];
const escapingChanged = new IfElseSynthesizer().synthesizeEscapingArmBranches(
  escapingArm,
);
const escapingBody = (escapingArm[0] as IfNode).thenBlock.statements;
const firstGuard = escapingBody[1] as IfNode;
const secondGuard = firstGuard.thenBlock.statements[1] as IfNode;
assert(
  "forward skips to an enclosing if continuation become nested guards",
  escapingChanged && escapingBody.length === 2 &&
    firstGuard.kind === AstKind.If &&
    (firstGuard.condition as BinaryExpr).op === BinaryOperator.Gt &&
    firstGuard.thenBlock.statements.length === 2 &&
    secondGuard.kind === AstKind.If &&
    (secondGuard.condition as BinaryExpr).op === BinaryOperator.Gt &&
    secondGuard.thenBlock.statements.length === 1 &&
    secondGuard.thenBlock.statements[0].kind === AstKind.ExprStmt,
);

const escapingElse = [
  new IfNode(
    [0x4880, 0x48b0],
    new VarRefExpr([0, 0], "outer"),
    new BlockNode([0x4880, 0x48b0], [
      new IfNode(
        [0x4884, 0x4890],
        new VarRefExpr([0, 0], "inner"),
        new BlockNode([0x4884, 0x4890], [
          printfStmt(0x4884, "then\n"),
          new GotoNode([0x488c, 0x4890], 0x48c0),
        ]),
      ),
      printfStmt(0x4890, "else\n"),
    ]),
  ),
  new ReturnNode([0x48c0, 0x48c4], new ConstExpr([0, 0], 0)),
];
new IfElseSynthesizer().synthesizeEscapingArmBranches(escapingElse);
const recoveredElse = (escapingElse[0] as IfNode).thenBlock
  .statements[0] as IfNode;
assert(
  "arm-ending jumps to an enclosing join recover a nested else",
  recoveredElse.kind === AstKind.If &&
    recoveredElse.thenBlock.statements.length === 1 &&
    recoveredElse.elseBlock?.statements.length === 1,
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

const throwTail = [
  new GotoNode([0x5800, 0x5804], 0x5810),
  new ThrowNode([0x5810, 0x5814], new VarRefExpr([0, 0], "error")),
];
assert(
  "one-statement throw target is inlined as a terminal tail",
  new IfElseSynthesizer().inlineReturnRegions(throwTail, 1) &&
    throwTail.length === 1 && throwTail[0].kind === AstKind.Throw,
);

const nestedTerminalTail = [
  new IfNode(
    [0x5900, 0x5940],
    new VarRefExpr([0, 0], "condition"),
    new BlockNode([0x5900, 0x5940], [
      new GotoNode([0x5900, 0x5904], 0x5920),
      new ReturnNode([0x5908, 0x590c], new ConstExpr([0, 0], -1)),
      new AssignmentNode(
        [0x5920, 0x5924],
        new VarRefExpr([0, 0], "result"),
        new ConstExpr([0, 0], 7),
      ),
      new ReturnNode(
        [0x5924, 0x5928],
        new VarRefExpr([0, 0], "result"),
      ),
    ]),
  ),
];
assert(
  "inlining prunes the original unreachable tail inside nested blocks",
  new IfElseSynthesizer().inlineReturnRegions(nestedTerminalTail, 2) &&
    (nestedTerminalTail[0] as IfNode).thenBlock.statements.length === 2,
);

const structuredTerminalTail = [
  new GotoNode([0x5980, 0x5984], 0x5990),
  new IfNode(
    [0x5990, 0x5998],
    new VarRefExpr([0, 0], "named"),
    new BlockNode([0x5990, 0x5998], [
      new AssignmentNode(
        [0x5994, 0x5998],
        new VarRefExpr([0, 0], "name"),
        new ConstExpr([0, 0], "worker"),
      ),
    ]),
  ),
  new ReturnNode([0x5998, 0x599c], new VarRefExpr([0, 0], "name")),
];
assert(
  "self-contained conditionals are duplicated with terminal tails",
  new IfElseSynthesizer().inlineReturnRegions(structuredTerminalTail, 3) &&
    structuredTerminalTail.length === 2 &&
    structuredTerminalTail[0].kind === AstKind.If &&
    structuredTerminalTail[1].kind === AstKind.Return,
);

const sharedDecision = [
  new IfNode(
    [0x5950, 0x5958],
    new VarRefExpr([0, 0], "early"),
    new BlockNode([0x5954, 0x5958], [
      new GotoNode([0x5954, 0x5958], 0x5988),
    ]),
  ),
  new GotoNode([0x5960, 0x5964], 0x5990),
  printfStmt(0x5988, "before"),
  ...structuredTerminalTail,
];
assert(
  "overlapping return regions keep a shared conditional in one place",
  !new IfElseSynthesizer().inlineReturnRegions(sharedDecision, 4) &&
    sharedDecision.length === 5,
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

{
  const guard = (addr: number) =>
    new IfNode(
      [addr, addr + 4],
      new CallExpr([addr, addr + 4], "check" + addr, []),
      new BlockNode([addr, addr + 4], [new GotoNode([addr, addr + 4], 100)]),
    );
  const synth = new IfElseSynthesizer();
  const chain = [guard(4), guard(12), guard(20)];
  synth.synthesizeShortCircuits(chain);
  assert(
    "shared exits test each call lazily and in order",
    chain.length === 1 &&
      chain[0].condition.toString() ===
        "((check4() || check12()) || check20())",
  );
  for (const addr of [8, 12]) {
    const joined = [guard(4), guard(12), new GotoNode([16, 20], addr)];
    synth.synthesizeShortCircuits(joined);
    assert(
      "an external entry protects the second condition",
      joined.length === 3,
    );
  }
}

for (const entry of [false, true]) {
  const guard = skipIf(4, 16, "a", "b");
  const block = new BlockNode([4, 16], [
    guard,
    ...(entry ? [new LabelNode([8, 8], "label_8")] : []),
    printfStmt(8, "work"),
  ]);
  const list = [
    new IfNode([0, 16], new VarRefExpr([0, 4], "flag"), block),
    new LabelNode([16, 16], "label_10"),
  ];
  const changed = new IfElseSynthesizer().synthesizeEscapingArmBranches(
    list,
    true,
  );
  assert(
    "labeled continuation guards require a closed arm " + entry,
    changed === !entry,
  );
}

for (const effect of [false, true]) {
  const arm = (at: number) =>
    new BlockNode([at, at + 8], [
      skipIf(at, 24, "a", "b"),
      printfStmt(at + 4, "work"),
    ]);
  const left = arm(4), right = arm(12);
  const r: [number, number] = [20, 24];
  const select = new AssignmentNode(
    r,
    new VarRefExpr(r, "x0"),
    new ConditionalExpr(
      r,
      new VarRefExpr(r, "flag"),
      effect ? new CallExpr(r, "f", []) : new VarRefExpr(r, "x1"),
      new VarRefExpr(r, "x2"),
    ),
  );
  const list = [
    new IfNode([0, 20], new VarRefExpr([0, 4], "c"), left, right),
    select,
    new LabelNode([24, 24], "label_18"),
  ];
  new IfElseSynthesizer().synthesizeEscapingArmBranches(list, true);
  assert(
    "only pure shared selects move inside both fallthrough guards " + effect,
    effect
      ? list[1] === select
      : list.length === 2 && [left, right].every((arm) =>
        arm.statements.length === 1 &&
        (arm.statements[0] as IfNode).thenBlock.statements[1] instanceof
          AssignmentNode
      ),
  );
}

for (const indirect of [true, false]) {
  const jump = new CallExpr([0, 4], "dispatch", []);
  jump.branchTargets = [12];
  const inner = [
    skipIf(8, 16, "a", "b"),
    printfStmt(12, "inside"),
    printfStmt(16, "exit"),
  ];
  const outer = new IfNode(
    [4, 20],
    new VarRefExpr([4, 8], "flag"),
    new BlockNode([8, 20], inner),
  );
  const root = [
    indirect ? new ExprStmtNode([0, 4], jump) : new GotoNode([0, 4], 12),
    outer,
  ];
  new IfElseSynthesizer().synthesizeForwardBranches(root);
  assert(
    "an external entry from a parent list preserves the skipped region " +
      indirect,
    inner.length === 3,
  );
}

{
  const arm = new BlockNode([4, 12], [
    skipIf(4, 32, "a", "b"),
    printfStmt(8, "work"),
  ]);
  const root = [
    new IfNode(
      [0, 24],
      new VarRefExpr([0, 4], "flag"),
      arm,
      new BlockNode([12, 24], [
        new GotoNode([12, 16], 20),
        printfStmt(20, "other"),
      ]),
    ),
    printfStmt(32, "exit"),
  ];
  new IfElseSynthesizer().synthesizeEscapingArmBranches(root);
  assert(
    "a sibling landing before the shared exit is outside the moved arm",
    arm.statements.length === 1 && arm.statements[0] instanceof IfNode,
  );
}

for (
  const mode of ["closed", "external", "indirect", "wrong exit", "fallthrough"]
) {
  const nested = skipIf(8, 32, "x", "y");
  const left = printfStmt(12, "left"),
    right = printfStmt(32, "right"),
    shared = printfStmt(36, "shared"),
    fallback = printfStmt(20, "fallback");
  const outer = new IfNode(
    [4, 20],
    new VarRefExpr([4, 8], "ready"),
    new BlockNode([8, 20], [nested, left, new GotoNode([16, 20], 36)]),
  );
  const skip = new GotoNode([24, 28], 40);
  if (mode === "wrong exit") skip.label = "unrelated";
  const arm = new BlockNode([4, 40], [
    outer,
    fallback,
    ...mode === "fallthrough" ? [] : [skip],
    right,
    shared,
  ]);
  const dispatch = new CallExpr([0, 4], "dispatch", []);
  if (mode === "indirect") dispatch.branchTargets = [32];
  const root = new BlockNode([0, 44], [
    mode === "external"
      ? new GotoNode([0, 4], 32)
      : new ExprStmtNode([0, 4], dispatch),
    new IfNode([0, 40], new VarRefExpr([0, 4], "enabled"), arm),
    printfStmt(40, "after"),
  ]);
  const synth = new IfElseSynthesizer();
  new GotoLabeler().labelGotos(
    root,
    undefined,
    (list) => synth.synthesizeEscapingArmBranches(list, true),
  );
  assert(
    "nested exits require a closed diamond " + mode,
    mode === "closed"
      ? arm.statements.length === 1 &&
        outer.thenBlock.statements.length === 2 &&
        outer.thenBlock.statements[0] === nested &&
        outer.thenBlock.statements[1] === shared &&
        outer.elseBlock?.statements[0] === fallback &&
        nested.thenBlock.statements[0] === right &&
        nested.elseBlock?.statements[0] === left
      : !outer.elseBlock && arm.statements.includes(shared),
  );
}

for (const duplicate of [false, true]) {
  const r: [number, number] = [4, 8];
  const dest = printfStmt(16, "landing");
  const body = new BlockNode(r, [
    new AssignmentNode(r, new VarRefExpr(r, "arg"), new ConstExpr(r, 1)),
    new GotoNode(r, 16),
  ]);
  const select = new IfNode(r, new VarRefExpr(r, "cond"), body);
  const synth = new IfElseSynthesizer();
  synth.dropSelectArmFallthroughGotos([
    select,
    dest,
    ...duplicate ? [printfStmt(16, "other")] : [],
  ], (name) => name === "arg");
  assert(
    "select fallthrough needs a unique landing " + duplicate,
    body.statements.length === (duplicate ? 2 : 1),
  );
  const loop = new LoopNode(
    r,
    LoopType.DoWhile,
    undefined,
    new ConstExpr(r, 1),
    undefined,
    new BlockNode(r, [dest]),
  );
  const list = [
    new GotoNode(r, 16),
    loop,
    ...duplicate
      ? [
        new IfNode(
          r,
          new VarRefExpr(r, "c"),
          new BlockNode(r, [printfStmt(16, "other")]),
        ),
      ]
      : [],
  ];
  synth.dropFallthroughGotos(list);
  assert(
    "rotated loop fallthrough needs a unique landing " + duplicate,
    (list[0] === loop) === !duplicate,
  );
}

for (const mode of ["nested", "loop", "disabled"]) {
  const r: [number, number] = [4, 8];
  const inner = new IfNode(
    r,
    new VarRefExpr(r, "inner"),
    new BlockNode(r, [printfStmt(16, "tail")]),
  );
  const body = new BlockNode(r, [inner]);
  const outer = mode === "loop"
    ? new LoopNode(
      r,
      LoopType.While,
      undefined,
      new ConstExpr(r, 1),
      undefined,
      body,
    )
    : new IfNode(r, new VarRefExpr(r, "outer"), body);
  const entry = new BlockNode(r, [new GotoNode(r, 16)]);
  const list = [
    new IfNode(r, new VarRefExpr(r, "cond"), entry),
    outer,
    new ReturnNode([20, 24]),
  ];
  new IfElseSynthesizer().inlineReturnRegions(list, 2, mode !== "disabled");
  assert(
    "only continue through enclosing if arms " + mode,
    mode === "nested"
      ? entry.statements[0] instanceof ExprStmtNode &&
        entry.statements[1] instanceof ReturnNode
      : entry.statements[0] instanceof GotoNode,
  );
}

for (const mode of ["pure", "call", "other-entry", "intervening", "nested"]) {
  const r: [number, number] = [4, 8];
  const condition = mode === "call"
    ? new CallExpr(r, "probe", [])
    : new VarRefExpr(r, "ready");
  const guard = new IfNode(
    r,
    condition,
    new BlockNode(r, [new GotoNode(r, 16)]),
  );
  const tail = new ReturnNode([20, 24]);
  const list: AstNode[] = [guard, tail];
  if (mode === "other-entry") list.push(new GotoNode([24, 28], 4));
  if (mode === "intervening") list.splice(1, 0, printfStmt(12, "work"));
  if (mode === "nested") {
    list.push(
      new IfNode(
        [28, 32],
        condition,
        new BlockNode(r, [printfStmt(16, "nested")]),
      ),
    );
  }
  new IfElseSynthesizer().dropEmptySkips(list);
  assert(
    "only remove guards reaching their own continuation " + mode,
    mode === "pure"
      ? list.length === 1 && list[0] === tail
      : mode === "call"
      ? list.length === 2 && list[0] instanceof ExprStmtNode &&
        list[0].expr === condition
      : list[0] === guard,
  );
}

for (const entry of [0, 8, 12, 16]) {
  const first = skipIf(4, 32, "a", "b");
  const second = skipIf(12, 32, "c", "d");
  const work = printfStmt(20, "ready");
  const list: AstNode[] = [first, second, work, new ReturnNode([32, 36])];
  if (entry) list.push(new GotoNode([36, 40], entry));
  new IfElseSynthesizer().synthesizeForwardBranches(list);
  assert(
    "same-target skips form a conjunction only for a single-entry test at " +
      entry,
    entry
      ? !(first.condition instanceof BinaryExpr &&
        first.condition.op === BinaryOperator.LogAnd)
      : first.condition.toString() === "((a > b) && (c > d))" &&
        first.thenBlock.statements.length === 1 &&
        first.thenBlock.statements[0] === work,
  );
}
