// test/goto-labeler-test.ts
// Unstructured intra-function jumps get explicit labels.

import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { GotoLabeler } from "../src/structurer/GotoLabeler.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const switchNode = new SwitchNode(
  [0x1000, 0x1100],
  new VarRefExpr(
    [0x1000, 0x1004],
    "selector",
  ),
  [
    new SwitchCase(
      [0x1020, 0x1030],
      0,
      new BlockNode([0x1020, 0x1030], [
        new GotoNode([0x1028, 0x102c], 0x1000),
      ]),
    ),
    new SwitchCase(
      [0x1040, 0x1050],
      1,
      new BlockNode([0x1040, 0x1050], [new BreakNode([0x1048, 0x1048])]),
    ),
  ],
);
const root = new BlockNode([0x1000, 0x1200], [switchNode]);

{
  const destination = new AssignmentNode(
    [0x80, 0x84],
    new VarRefExpr([0x80, 0x84], "value"),
    new ConstExpr([0x80, 0x84], 7),
  );
  const moved = new IfNode(
    [0x120, 0x140],
    new ConstExpr([0x120, 0x124], 1),
    new BlockNode([0x120, 0x140], [destination]),
  );
  const shared = new BlockNode([0x100, 0x140], [
    new GotoNode([0x100, 0x104], 0x80),
    moved,
  ]);
  new GotoLabeler().labelGotos(shared);
  assert(
    "moved shared tail label uses the exact descendant outside its parent's range",
    shared.statements[0] instanceof GotoNode &&
      moved.thenBlock.statements[0] instanceof LabelNode &&
      moved.thenBlock.statements[1] === destination,
  );
}

new GotoLabeler().labelGotos(root);

assert("label is inserted before switch target", root.statements.length === 2);
assert(
  "inserted statement is label",
  root.statements[0].kind === AstKind.Label,
);
assert(
  "goto target label names match",
  (root.statements[0] as any).name === "label_1000" &&
    ((switchNode.cases[0].body.statements[0] as GotoNode).label ===
      "label_1000"),
);

// A jump target that lands in an address gap inside a nested block — no
// statement starts exactly there because a folded instruction (e.g. the
// adrp/add pair of a store operand) left the address unrepresented — must
// still place its label inside that block, not hoist it to the enclosing
// scope where it would fabricate a backward jump.
const assign = (addr: number): AssignmentNode =>
  new AssignmentNode(
    [addr, addr + 4],
    new VarRefExpr([0, 0], "x"),
    new ConstExpr([0, 0], addr),
  );
const gapThen = new BlockNode([0x104, 0x154], [
  assign(0x104),
  new GotoNode([0x108, 0x10c], 0x140),
  assign(0x110),
  assign(0x150), // label_140 belongs immediately before this (0x140 < 0x150)
]);
const gapRoot = new BlockNode([0x100, 0x160], [
  assign(0x100),
  new IfNode(
    [0x104, 0x154],
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Ne,
      new VarRefExpr([0, 0], "x"),
      new ConstExpr([0, 0], 0),
    ),
    gapThen,
  ),
]);

new GotoLabeler().labelGotos(gapRoot);

assert(
  "gap-target label is not hoisted above the enclosing if",
  gapRoot.statements.length === 2 &&
    gapRoot.statements.every((s) => s.kind !== AstKind.Label),
);
const gapLabelIdx = gapThen.statements.findIndex((s) =>
  s.kind === AstKind.Label && (s as LabelNode).name === "label_140"
);
assert(
  "gap-target label is placed inside the block, before the next statement",
  gapLabelIdx >= 0 &&
    gapThen.statements[gapLabelIdx + 1]?.addrRange[0] === 0x150,
);

// Tail duplication (inlined return regions) copies higher-addressed
// statements in front of a lower-addressed label target:
//   if (c) goto label_140; A(0x130); [copy of 0x1f4..0x1fc: ...; return;]
//   B(0x150) ...
// The label must land before B (the nearest later address), not before the
// copied return region that merely comes first in list order.
const dupList: any[] = [
  new IfNode(
    [0x120, 0x128],
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Eq,
      new VarRefExpr([0, 0], "x"),
      new ConstExpr([0, 0], 0),
    ),
    new BlockNode([0x124, 0x128], [new GotoNode([0x124, 0x128], 0x140)]),
  ),
  assign(0x130),
  assign(0x1f4), // inlined copy of the return region
  assign(0x1f8),
  assign(0x150), // label_140 belongs immediately before this
  assign(0x160),
];
const dupRoot = new BlockNode([0x120, 0x200], dupList);
new GotoLabeler().labelGotos(dupRoot);
const dupLabelIdx = dupList.findIndex((s) =>
  s.kind === AstKind.Label && (s as LabelNode).name === "label_140"
);
assert(
  "gap-target label follows the nearest later address, not list order",
  dupLabelIdx >= 0 && dupList[dupLabelIdx + 1]?.addrRange[0] === 0x150 &&
    dupList[dupLabelIdx - 1]?.addrRange[0] === 0x1f8,
);

{
  const block = new IRBasicBlock(0x140);
  for (const addr of [0x140, 0x144, 0x148]) {
    block.addInstruction(new IRInstruction(addr, addr + 4, IROpcode.Assign));
  }
  const thenBranch = new BlockNode([0x100, 0x204], [
    assign(0x104),
    assign(0x200),
  ]);
  const elseBranch = new BlockNode([0x110, 0x154], [
    new GotoNode([0x110, 0x114], 0x140),
    assign(0x120),
    assign(0x148),
    assign(0x150),
  ]);
  const root = new BlockNode([0x100, 0x204], [
    new IfNode(
      [0x100, 0x204],
      new VarRefExpr([0x100, 0x104], "guard"),
      thenBranch,
      elseBranch,
    ),
  ]);
  new GotoLabeler().labelGotos(root, new Map([[0x140, block]]));
  assert(
    "a folded entry uses its surviving basic block, not a copied return in the first arm",
    thenBranch.statements.length === 2 &&
      elseBranch.statements[2] instanceof LabelNode &&
      elseBranch.statements[2].name === "label_140" &&
      elseBranch.statements[3].addrRange[0] === 0x148,
  );
}

const fallthrough = new BlockNode([0x100, 0x200], [
  new GotoNode([0x100, 0x104], 0x120),
  assign(0x120),
]);
new GotoLabeler().labelGotos(fallthrough);
assert(
  "labels introduced only for removed fallthrough jumps disappear",
  fallthrough.statements.length === 1 &&
    fallthrough.statements[0].kind === AstKind.Assignment,
);
const external = new LabelNode([0x80, 0x80], "external");
const retained = new BlockNode([0x80, 0x200], [
  external,
  new GotoNode([0x100, 0x104], 0x120),
  assign(0x120),
  new GotoNode([0x124, 0x128], 0x120),
]);
new GotoLabeler().labelGotos(retained);
assert(
  "preexisting external labels remain intact",
  retained.statements.includes(external),
);
assert(
  "a label shared with another jump remains live",
  retained.statements.some((node) =>
    node instanceof LabelNode && node.name === "label_120"
  ),
);

const existingGeneratedName = new LabelNode([0x120, 0x120], "label_120");
const existingFallthrough = new BlockNode([0x100, 0x200], [
  new GotoNode([0x100, 0x104], 0x120),
  existingGeneratedName,
  assign(0x120),
]);
new GotoLabeler().labelGotos(existingFallthrough);
assert(
  "preexisting labels with generated names retain their identity",
  existingFallthrough.statements.length === 2 &&
    existingFallthrough.statements[0] === existingGeneratedName,
);

const generator = new CCodeGenerator();
assert(
  "C labels start at column zero while jumps retain block indentation",
  generator.generateStatement(new LabelNode([4, 4], "done"), 3) === "done:" &&
    generator.generateStatement(new GotoNode([0, 4], 4, "done"), 2) ===
      "        goto done;",
);

{
  const test = new CallExpr([4, 8], "poll", []);
  const body = new BlockNode([4, 12], [
    new IfNode([4, 8], test, new BlockNode([4, 8], [new GotoNode([4, 8], 8)])),
    new ExprStmtNode([8, 12], new CallExpr([8, 12], "done", [])),
  ]);
  new GotoLabeler().labelGotos(body);
  assert(
    "the fallthrough condition still executes once",
    body.statements.length === 2 &&
      body.statements[0] instanceof ExprStmtNode &&
      body.statements[0].expr === test,
  );
}

{
  // 0x10 jumps to 0x20, which only jumps to 0x30.
  const block = (addr: number, ...insts: IRInstruction[]) => {
    const result = new IRBasicBlock(addr);
    insts.forEach((inst) => result.addInstruction(inst));
    return result;
  };
  const jump = (addr: number, target = 0x30) => {
    const inst = new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Jmp,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("pc", 32)),
        new ConstantExpression(new IRConstant(target, 32)),
      ),
    );
    inst.jump = target;
    return inst;
  };
  const middle = block(0x20, jump(0x20));
  const last = block(0x30, new IRInstruction(0x30, 0x34, IROpcode.Ret, []));
  middle.addSuccessor(last);
  const blocks = new Map([[0x20, middle], [0x30, last]]);
  const site = new GotoNode([0x10, 0x14], 0x20);
  new GotoLabeler().threadJumps([site], blocks);
  assert(
    "a jump to a jump-only block goes to its destination",
    site.target === 0x30 && site.label === new GotoNode([0, 0], 0x30).label,
  );
  const kept = new GotoNode([0x10, 0x14], 0x20);
  const middleJump = new GotoNode([0x20, 0x24], 0x30);
  new GotoLabeler().threadJumps([kept, middleJump], blocks);
  assert("a jump that still has its statement stays", kept.target === 0x20);
  for (const kind of ["delay", "indirect", "opaque"]) {
    const inst = jump(0x20);
    if (kind === "delay") inst.delaySlots = 1;
    if (kind === "indirect") inst.opType = "ujmp";
    if (kind === "opaque") inst.unlifted = ["?"];
    middle.instructions = [inst];
    const site = new GotoNode([0x10, 0x14], 0x20);
    new GotoLabeler().threadJumps([site], blocks);
    assert("keep " + kind + " transfer", site.target === 0x20);
  }
  const self = block(0x40, jump(0x40, 0x40));
  self.addSuccessor(self);
  const spin = new GotoNode([0x10, 0x14], 0x40);
  new GotoLabeler().threadJumps([spin], new Map([[0x40, self]]));
  assert("an empty infinite loop keeps its target", spin.target === 0x40);
  const first = block(0x50, jump(0x50, 0x60));
  const second = block(0x60, jump(0x60, 0x50));
  first.addSuccessor(second);
  second.addSuccessor(first);
  const cycle = new GotoNode([0x10, 0x14], 0x50);
  new GotoLabeler().threadJumps(
    [cycle],
    new Map([[0x50, first], [0x60, second]]),
  );
  assert("a cycle preserves its entry point", cycle.target === 0x50);
}
