// test/prologue-filter-test.ts
// Focused tests for semantic statement reduction.

import {
  AssignmentNode,
  AstKind,
  ConstExpr,
  MemExpr,
  ReturnNode,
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
