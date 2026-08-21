// test/prologue-filter-test.ts
// Focused tests for semantic statement reduction.

import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ArchModel, isFlagReg } from "../src/arch/ArchUtils.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const filter = new PrologueEpilogueFilter();

const liveAssignment = new AssignmentNode(
  [0, 1],
  new VarRefExpr([0, 0], "value"),
  new ConstExpr([0, 0], 7),
);
const liveReduced = filter.reduceToMeaningful([
  liveAssignment,
  new ReturnNode([1, 2], new VarRefExpr([0, 0], "value")),
]);
assert(
  "keeps assignment read by later return",
  liveReduced[0] === liveAssignment,
);

const deadReduced = filter.reduceToMeaningful([
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "w8"),
    new ConstExpr([0, 0], 1),
  ),
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("drops dead register assignment", deadReduced.length === 1);
assert(
  "keeps return after dropping dead assignment",
  deadReduced[0].kind === AstKind.Return,
);

const memoryWrite = new AssignmentNode(
  [0, 1],
  new MemExpr([0, 0], new VarRefExpr([0, 0], "global_ptr")),
  new ConstExpr([0, 0], 42),
);
const memoryReduced = filter.reduceToMeaningful([
  memoryWrite,
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("keeps memory write side effect", memoryReduced[0] === memoryWrite);

const prologueReduced = filter.filter([
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "ebp"),
    new VarRefExpr([0, 0], "esp"),
  ),
  new ReturnNode([1, 2], new ConstExpr([0, 0], 0)),
]);
assert("filters 32-bit frame pointer setup", prologueReduced.length === 1);

const x86Arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "A0", reg: "eax" },
    { role_str: "R0", reg: "eax" },
    { role_str: "SP", reg: "esp" },
    { role_str: "BP", reg: "ebp" },
    { role_str: "PC", reg: "eip" },
  ],
  reg_info: [
    { name: "eax", size: 32 },
    { name: "esp", size: 32 },
    { name: "ebp", size: 32 },
    { name: "eip", size: 32 },
  ],
});
const returnRegisterAssignment = new AssignmentNode(
  [2, 3],
  new VarRefExpr([0, 0], "eax"),
  new VarRefExpr([0, 0], "counter"),
);
assert(
  "prologue filtering preserves return-register computations",
  new PrologueEpilogueFilter(x86Arch).filter([returnRegisterAssignment])[0] ===
    returnRegisterAssignment,
);

const localLoad = new AssignmentNode(
  [3, 4],
  new VarRefExpr([0, 0], "eax"),
  new VarRefExpr([0, 0], "parsed"),
);
const localLoadLoop = new LoopNode(
  [3, 8],
  LoopType.For,
  undefined,
  undefined,
  undefined,
  new BlockNode([3, 8], [localLoad]),
);
new PrologueEpilogueFilter(x86Arch).removeUnpairedSlotRestores(
  [localLoadLoop],
  (name) => name === "parsed",
);
assert(
  "local loads inside loops are not mistaken for epilogue restores",
  localLoadLoop.body.statements[0] === localLoad,
);

const switchNode = new SwitchNode([0, 10], new VarRefExpr([0, 0], "x16"), [
  new SwitchCase(
    [1, 9],
    72,
    new BlockNode([1, 9], [
      new AssignmentNode(
        [1, 2],
        new VarRefExpr([0, 0], "w8"),
        new ConstExpr([0, 0], 1),
      ),
      new AssignmentNode(
        [2, 3],
        new VarRefExpr([0, 0], "x9"),
        new ConstExpr([0, 0], 4295016448),
      ),
      new AssignmentNode(
        [3, 4],
        new MemExpr([0, 0], new VarRefExpr([0, 0], "0x10000c0d4")),
        new VarRefExpr([0, 0], "w8"),
      ),
      new ContinueNode([4, 5]),
    ]),
  ),
]);
filter.reduceToMeaningful([switchNode]);
assert(
  "reduces dead base-register assignments inside switch cases",
  switchNode.cases[0].body.statements.length === 3 &&
    (switchNode.cases[0].body.statements[1] as AssignmentNode).target instanceof
      MemExpr,
);

const consumedCall = new CallExpr([0x100, 0x104], "getenv", [
  new ConstExpr([0, 0], "TERM"),
]);
const consumingCall = new CallExpr([0x104, 0x108], "puts", [consumedCall]);
const consumedStmts = [
  new ExprStmtNode([0x100, 0x104], consumedCall),
  new ExprStmtNode([0x104, 0x108], consumingCall),
];
filter.removeCallsConsumedByLaterExpressions(consumedStmts);
assert(
  "removes standalone call consumed by later expression",
  consumedStmts.length === 1 && consumedStmts[0].addrRange[0] === 0x104,
);

// --- flag-register write filtering ------------------------------------------

const flagLoopBody = new BlockNode([0x10, 0x20], [
  new ExprStmtNode(
    [0x10, 0x14],
    new CallExpr([0x10, 0x14], "printf", [new ConstExpr([0, 0], "%d")]),
  ),
  new AssignmentNode(
    [0x14, 0x18],
    new VarRefExpr([0, 0], "vf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Shr,
      new VarRefExpr([0, 0], "w20"),
      new ConstExpr([0, 0], 31),
    ),
  ),
]);
const flagLoop = new LoopNode(
  [0x10, 0x20],
  LoopType.For,
  undefined,
  new BinaryExpr(
    [0, 0],
    BinaryOperator.Ne,
    new VarRefExpr([0, 0], "w20"),
    new ConstExpr([0, 0], 3),
  ),
  undefined,
  flagLoopBody,
);
const flagStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  flagLoop,
  new ReturnNode([0x20, 0x24], new ConstExpr([0, 0], 3)),
];
filter.removeDeadFlagAssignments(flagStmts, isFlagReg);
assert(
  "removes dead flag write inside loop body",
  flagLoopBody.statements.length === 1 &&
    flagLoopBody.statements[0].kind === AstKind.ExprStmt,
);

const readFlagAssign = new AssignmentNode(
  [0x30, 0x34],
  new VarRefExpr([0, 0], "zf"),
  new ConstExpr([0, 0], 1),
);
const readFlagStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  readFlagAssign,
  new ReturnNode([0x34, 0x38], new VarRefExpr([0, 0], "zf")),
];
filter.removeDeadFlagAssignments(readFlagStmts, isFlagReg);
assert(
  "keeps flag write that is still read",
  readFlagStmts.length === 2 && readFlagStmts[0] === readFlagAssign,
);

// --- call-consumed argument setup -------------------------------------------

const argIndexOf = (name: string): number => {
  const match = name.match(/^[wx]([0-7])$/);
  return match ? Number(match[1]) : -1;
};

const argSetupStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x40, 0x44],
    new VarRefExpr([0, 0], "x0"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x44, 0x48],
    new CallExpr([0x44, 0x48], "printf", [new ConstExpr([0, 0], "fmt")]),
  ),
];
filter.removeCallConsumedArgAssignments(argSetupStmts, argIndexOf);
assert(
  "removes arg-register setup folded into call fact",
  argSetupStmts.length === 1 && argSetupStmts[0].kind === AstKind.ExprStmt,
);

const spelledArgStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x50, 0x54],
    new VarRefExpr([0, 0], "x0"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x54, 0x58],
    new CallExpr([0x54, 0x58], "printf", [new VarRefExpr([0, 0], "x0")]),
  ),
];
filter.removeCallConsumedArgAssignments(spelledArgStmts, argIndexOf);
assert(
  "keeps arg-register setup when call still spells the register",
  spelledArgStmts.length === 2,
);

const unrecoveredArgStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  new AssignmentNode(
    [0x60, 0x64],
    new VarRefExpr([0, 0], "x1"),
    new VarRefExpr([0, 0], "x19"),
  ),
  new ExprStmtNode(
    [0x64, 0x68],
    new CallExpr([0x64, 0x68], "printf", [new ConstExpr([0, 0], "fmt")]),
  ),
];
filter.removeCallConsumedArgAssignments(unrecoveredArgStmts, argIndexOf);
assert(
  "keeps arg-register setup when fact has no value for that slot",
  unrecoveredArgStmts.length === 2,
);

// --- consumed callsite spill stores -----------------------------------------

const spillBody = new BlockNode([0x70, 0x80], [
  new AssignmentNode(
    [0x70, 0x74],
    new VarRefExpr([0, 0], "var_0h"),
    new VarRefExpr([0, 0], "x20"),
  ),
  new ExprStmtNode(
    [0x74, 0x78],
    new CallExpr([0x74, 0x78], "printf", [
      new ConstExpr([0, 0], "fmt"),
      new VarRefExpr([0, 0], "x20"),
    ]),
  ),
]);
const spillLoop = new LoopNode(
  [0x70, 0x80],
  LoopType.For,
  undefined,
  undefined,
  undefined,
  spillBody,
);
filter.removeConsumedCallsiteStores([spillLoop], new Set([0x70]));
assert(
  "removes spill store consumed by callsite fact",
  spillBody.statements.length === 1 &&
    spillBody.statements[0].kind === AstKind.ExprStmt,
);

const namedSpill = new AssignmentNode(
  [0x90, 0x94],
  new VarRefExpr([0, 0], "arg"),
  new VarRefExpr([0, 0], "x8"),
);
const namedSpillStmts: import("../src/ast/HighLevelAST.ts").AstNode[] = [
  namedSpill,
  new ExprStmtNode(
    [0x94, 0x98],
    new CallExpr([0x94, 0x98], "printf", [
      new ConstExpr([0, 0], "fmt"),
      new VarRefExpr([0, 0], "arg"),
    ]),
  ),
];
filter.removeConsumedCallsiteStores(namedSpillStmts, new Set([0x90]));
assert(
  "keeps store whose variable still has readers",
  namedSpillStmts.length === 2 && namedSpillStmts[0] === namedSpill,
);

const consumedCallBody = new BlockNode([0xa0, 0xb0], [
  new ExprStmtNode(
    [0xa0, 0xa4],
    new CallExpr([0xa0, 0xa4], "CFStringGetLength", [
      new VarRefExpr([0, 0], "source"),
    ]),
  ),
  new ExprStmtNode(
    [0xa4, 0xa8],
    new CallExpr([0xa4, 0xa8], "CFStringGetMaximumSizeForEncoding", [
      new CallExpr([0xa0, 0xa4], "CFStringGetLength", [
        new VarRefExpr([0, 0], "source"),
      ]),
      new VarRefExpr([0, 0], "kCFStringEncodingUTF8"),
    ]),
  ),
]);
const consumedCallLoop = new LoopNode(
  [0xa0, 0xb0],
  LoopType.While,
  undefined,
  new ConstExpr([0, 0], 1),
  undefined,
  consumedCallBody,
);
filter.removeConsumedCallsiteStatements(
  [consumedCallLoop],
  new Set([0xa0]),
);
assert(
  "removes nested standalone calls consumed by callsite facts",
  consumedCallBody.statements.length === 1 &&
    consumedCallBody.statements[0].addrRange[0] === 0xa4,
);

// removeOverwrittenFlagStores: a pure flag store whose value is overwritten
// before any read is dead; a read (even one, elsewhere) no longer keeps every
// intermediate store alive.
const flag = (name: string, v: number) =>
  new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], name),
    new ConstExpr([0, 0], v),
  );
{
  const vfDead = flag("vf", 1);
  const vfRedef = flag("vf", 3);
  const list: any[] = [
    vfDead,
    new AssignmentNode(
      [1, 2],
      new VarRefExpr([0, 0], "x8"),
      new ConstExpr([0, 0], 2),
    ),
    vfRedef,
    new ReturnNode([3, 4], new VarRefExpr([0, 0], "x8")),
  ];
  filter.removeOverwrittenFlagStores(list, isFlagReg);
  assert(
    "removes a flag store overwritten before any read",
    !list.includes(vfDead) && list.includes(vfRedef),
  );
}
{
  const vfLive = flag("vf", 1);
  const read = new AssignmentNode(
    [1, 2],
    new VarRefExpr([0, 0], "nf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Or,
      new VarRefExpr([0, 0], "vf"),
      new ConstExpr([0, 0], 0),
    ),
  );
  const list: any[] = [
    vfLive,
    read,
    new ReturnNode([2, 3], new VarRefExpr([0, 0], "nf")),
  ];
  filter.removeOverwrittenFlagStores(list, isFlagReg);
  assert(
    "keeps a flag store read before its redefinition",
    list.includes(vfLive),
  );
}
{
  const vfSelf = new AssignmentNode(
    [0, 1],
    new VarRefExpr([0, 0], "vf"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Or,
      new VarRefExpr([0, 0], "vf"),
      new ConstExpr([0, 0], 1),
    ),
  );
  const list: any[] = [vfSelf, flag("vf", 2)];
  filter.removeOverwrittenFlagStores(list, isFlagReg);
  assert("keeps a self-referential flag store", list.includes(vfSelf));
}
{
  const vfCond = flag("vf", 1);
  const ifNode = new IfNode(
    [1, 2],
    new VarRefExpr([0, 0], "c"),
    new BlockNode([1, 2], [
      new AssignmentNode(
        [1, 2],
        new VarRefExpr([0, 0], "y"),
        new VarRefExpr([0, 0], "vf"),
      ),
    ]),
  );
  const list: any[] = [vfCond, ifNode, flag("vf", 2)];
  filter.removeOverwrittenFlagStores(list, isFlagReg);
  assert(
    "keeps a flag store read inside a following conditional",
    list.includes(vfCond),
  );
}
