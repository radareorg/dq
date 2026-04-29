// test/prologue-filter-test.ts
// Focused tests for semantic statement reduction.

import {
  AssignmentNode,
  AstKind,
  BlockNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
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
