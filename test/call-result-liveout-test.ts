import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { countAst } from "../src/ast/AstTraversal.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const range: [number, number] = [0x1000, 0x1004];
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "R0", reg: "x0" }],
  reg_info: [
    { name: "x0", size: 64, offset: 0, type_str: "gpr" },
    { name: "w0", size: 32, offset: 0, type_str: "gpr" },
    { name: "x8", size: 64, offset: 64, type_str: "gpr" },
  ],
});
const filter = new PrologueEpilogueFilter(arch);
const ref = (name: string) => new VarRefExpr(range, name);
function producer(type = TypeInfo.integer(32)): CallExpr {
  const call = new CallExpr(range, "check_value", []);
  call.returnStorage = "x0";
  call.typeInfo = type;
  return call;
}

{
  const call = producer();
  const block = new BlockNode(range, [new ExprStmtNode(range, call)]);
  filter.foldCallResultsIntoAssignments([
    block,
    new ReturnNode(range, ref("w0")),
  ]);
  assert(
    "plain nested blocks preserve live-out results",
    block.statements[0] instanceof AssignmentNode,
  );
}
{
  const call = producer();
  const body = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const loop = new LoopNode(
    range,
    LoopType.DoWhile,
    undefined,
    ref("w0"),
    undefined,
    body,
  );
  filter.foldCallResultsIntoAssignments([loop]);
  assert(
    "loop conditions consume the call's saved result",
    body.statements[0] instanceof AssignmentNode,
  );
}
{
  const call = producer();
  const first = new SwitchCase(
    range,
    0,
    new BlockNode(range, [new ExprStmtNode(range, call)]),
  );
  const second = new SwitchCase(
    range,
    1,
    new BlockNode(range, [new ReturnNode(range, ref("w0"))]),
  );
  filter.foldCallResultsIntoAssignments([
    new SwitchNode(range, ref("choice"), [first, second]),
  ]);
  assert(
    "switch fallthrough preserves a result used by another case",
    first.body.statements[0] instanceof AssignmentNode,
  );
}
{
  const call = producer();
  const body = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const finallyBlock = new BlockNode(range, [
    new ExprStmtNode(
      range,
      new CallExpr([0x2000, 0x2004], "consume", [ref("w0")]),
    ),
  ]);
  filter.foldCallResultsIntoAssignments([
    new TryNode(range, body, undefined, undefined, finallyBlock),
  ]);
  assert(
    "finally continuations retain a call's result",
    body.statements[0] instanceof AssignmentNode,
  );
}
{
  const call = producer();
  const body = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const stmts = [
    new IfNode(range, ref("enabled"), body),
    new ReturnNode(range, call),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "a previously recovered call expression does not get another result assignment",
    body.statements[0] instanceof ExprStmtNode,
  );
}
for (const result of ["x0", "w0"]) {
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const stmts = [
    new IfNode(range, ref("enabled"), arm),
    new ReturnNode(range, ref(result)),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    `conditional call defines its ${result} live-out result`,
    arm.statements[0] instanceof AssignmentNode &&
      arm.statements[0].value === call &&
      arm.statements[0].target instanceof VarRefExpr &&
      arm.statements[0].target.name === "x0",
  );
  assert(
    "live-out preservation evaluates the conditional call once",
    countAst(stmts, (node) => node === call) === 1,
  );
}
for (const destination of ["copy", "store", "declaration"]) {
  const call = producer();
  const use = destination === "copy"
    ? new AssignmentNode(range, ref("x8"), ref("x0"))
    : destination === "store"
    ? new AssignmentNode(range, new MemExpr(range, ref("output")), ref("w0"))
    : new VariableDeclNode(
      range,
      "saved",
      TypeInfo.integer(32) as any,
      ref("w0"),
    );
  const body = new BlockNode(range, [new ExprStmtNode(range, call), use]);
  const stmts = [
    new IfNode(range, ref("enabled"), body),
    new ReturnNode(range, ref("w0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    `local ${destination} and outer return share the original call definition`,
    body.statements[0] instanceof AssignmentNode &&
      body.statements[0].value === call && body.statements[1] === use &&
      countAst(stmts, (node) => node === call) === 1,
  );
}
for (
  const [tested, result, op, restoresZero] of [
    ["x0", "x0", BinaryOperator.Ne, true],
    ["x0", "w0", BinaryOperator.Ne, true],
    ["w0", "x0", BinaryOperator.Ne, false],
    ["x8", "x0", BinaryOperator.Ne, false],
    ["x0", "x0", BinaryOperator.Eq, false],
  ] as const
) {
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const guarded = new IfNode(
    range,
    new BinaryExpr(range, op, ref(tested), new ConstExpr(range, 0)),
    arm,
  );
  filter.foldCallResultsIntoAssignments([
    guarded,
    new ReturnNode(range, ref(result)),
  ]);
  const edge = guarded.elseBlock?.statements[0];
  assert(
    `zero edge is proven for ${tested} ${op} 0 / return ${result}`,
    restoresZero
      ? edge instanceof AssignmentNode && edge.target instanceof VarRefExpr &&
        edge.target.name === tested && edge.value instanceof ConstExpr &&
        edge.value.value === 0
      : guarded.elseBlock === undefined,
  );
}
{
  const call = producer();
  const inner = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const outer = new BlockNode(range, [
    new IfNode(range, ref("second"), inner),
  ]);
  const stmts: AstNode[] = [
    new IfNode(range, ref("first"), outer),
    new ReturnNode(range, ref("w0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "nested branches retain outer live-out reads",
    inner.statements[0] instanceof AssignmentNode,
  );
}
{
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const stmts = [
    new IfNode(range, ref("enabled"), arm),
    new ReturnNode(range, new ConstExpr(range, 7)),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "unused nested call results stay plain calls",
    arm.statements[0] instanceof ExprStmtNode,
  );
}
{
  const call = producer(new TypeInfo("void", 0));
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  filter.foldCallResultsIntoAssignments([
    new IfNode(range, ref("enabled"), arm),
    new ReturnNode(range, ref("x0")),
  ]);
  assert(
    "void calls do not invent a live-out definition",
    arm.statements[0] instanceof ExprStmtNode,
  );
}

{
  const plain = new IfNode(
    range,
    new BinaryExpr(
      range,
      BinaryOperator.Ne,
      ref("x0"),
      new ConstExpr(range, 0),
    ),
    new BlockNode(range, [
      new AssignmentNode(range, ref("x0"), new ConstExpr(range, 7)),
    ]),
  );
  filter.foldCallResultsIntoAssignments([
    plain,
    new ReturnNode(range, ref("x0")),
  ]);
  assert(
    "zero-edge materialization is limited to newly escaped call results",
    plain.elseBlock === undefined,
  );
}

for (const parentRead of ["x0", "w0"]) {
  const call = producer();
  const arm = new BlockNode(range, [
    new ExprStmtNode(range, call),
    new AssignmentNode(range, ref("x0"), new ConstExpr(range, 7)),
  ]);
  filter.foldCallResultsIntoAssignments([
    new IfNode(range, ref("enabled"), arm),
    new ReturnNode(range, ref(parentRead)),
  ]);
  assert(
    `overwritten call result is not live through ${parentRead} continuation`,
    arm.statements[0] instanceof ExprStmtNode,
  );
}
{
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  filter.foldCallResultsIntoAssignments([
    new IfNode(range, ref("enabled"), arm),
    new AssignmentNode(range, ref("x0"), new ConstExpr(range, 7)),
    new ReturnNode(range, ref("w0")),
  ]);
  assert(
    "parent overwrite kills an earlier branch result",
    arm.statements[0] instanceof ExprStmtNode,
  );
}
for (const managed of [false, true]) {
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const clobber = new CallExpr(
    [0x2000, 0x2004],
    "replace_result",
    [],
    new TypeInfo("void", 0),
  );
  filter.foldCallResultsIntoAssignments([
    new IfNode(range, ref("enabled"), arm),
    new ExprStmtNode(range, clobber),
    new ReturnNode(range, ref("x0")),
  ], managed);
  assert(
    `later call respects managed register preservation=${managed}`,
    arm.statements[0] instanceof AssignmentNode === managed,
  );
  const caughtCall = producer();
  const body = new BlockNode(range, [new ExprStmtNode(range, caughtCall)]);
  const caught = new BlockNode(range, [
    new ExprStmtNode(
      range,
      new CallExpr([0x2000, 0x2004], "consume", [ref("x0")]),
    ),
  ]);
  filter.foldCallResultsIntoAssignments([
    new TryNode(range, body, "error", caught),
  ], managed);
  assert(
    `catch inputs respect managed register preservation=${managed}`,
    body.statements[0] instanceof AssignmentNode === managed,
  );
}
{
  const call = producer();
  const update = new AssignmentNode(
    range,
    ref("x0"),
    new BinaryExpr(
      range,
      BinaryOperator.Add,
      ref("x0"),
      new ConstExpr(range, 7),
    ),
  );
  const stmts = [
    new ExprStmtNode(range, call),
    update,
    new ReturnNode(range, ref("x0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "single-use immediate constant self-update keeps one inlined call",
    stmts[0] === update && countAst(stmts, (node) => node === call) === 1 &&
      (update.value as BinaryExpr).left === call,
  );
}
{
  const call = producer();
  const update = new AssignmentNode(
    range,
    ref("x0"),
    new BinaryExpr(range, BinaryOperator.Add, ref("x0"), ref("x0")),
  );
  const stmts = [
    new ExprStmtNode(range, call),
    update,
    new ReturnNode(range, ref("x0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "multi-use self-update keeps a single anchored call",
    stmts[0] instanceof AssignmentNode &&
      countAst(stmts, (node) => node === call) === 1,
  );
}

{
  const call = producer();
  const update = new AssignmentNode(
    range,
    ref("x0"),
    new BinaryExpr(
      range,
      BinaryOperator.LogOr,
      new ConstExpr(range, 1),
      ref("x0"),
    ),
  );
  const stmts = [
    new ExprStmtNode(range, call),
    update,
    new ReturnNode(range, ref("x0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "short-circuit self-updates cannot skip an inlined producer",
    stmts[0] instanceof AssignmentNode &&
      countAst(stmts, (node) => node === call) === 1,
  );
}
{
  const call = producer();
  const expression = new BinaryExpr(
    range,
    BinaryOperator.Add,
    call,
    new ConstExpr(range, 7),
  );
  const result = new ReturnNode([0x1010, 0x1014], ref("x0"));
  const stmts = [new AssignmentNode(range, ref("x0"), expression), result];
  filter.foldReturnRegisterUses(stmts);
  assert(
    "adjacent single-use call computation folds into return",
    stmts.length === 1 && result.expr === expression &&
      countAst(stmts, (node) => node === call) === 1,
  );
}
{
  const call = producer();
  const result = new ReturnNode([0x1010, 0x1014], ref("x0"));
  const stmts = [new AssignmentNode(range, ref("x0"), call), result];
  filter.foldReturnRegisterUses(stmts, [result.addrRange[0]]);
  assert(
    "return join cannot acquire a call from only one predecessor",
    stmts.length === 2 && result.expr instanceof VarRefExpr,
  );
}

{
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const lazy = new BinaryExpr(
    range,
    BinaryOperator.LogAnd,
    ref("enabled"),
    new CallExpr([0x2000, 0x2004], "replace_result", []),
  );
  filter.foldCallResultsIntoAssignments([
    new IfNode(range, ref("first"), arm),
    new ExprStmtNode(range, lazy),
    new ReturnNode(range, ref("x0")),
  ]);
  assert(
    "conditional nested calls do not kill a prior result on skipped paths",
    arm.statements[0] instanceof AssignmentNode,
  );
}

{
  const call = producer();
  const arm = new BlockNode(range, [new ExprStmtNode(range, call)]);
  const stmts = [
    new IfNode(range, ref("enabled"), arm),
    new GotoNode(range, 0x2000),
    new AssignmentNode(range, ref("x0"), new ConstExpr(range, 0)),
    new LabelNode([0x2000, 0x2004], "label_2000"),
    new ReturnNode([0x2004, 0x2008], ref("x0")),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "goto-skipped writes do not kill an earlier branch result",
    arm.statements[0] instanceof AssignmentNode,
  );
}

{
  const call = producer();
  const ret = new ReturnNode([0x1010, 0x1014], ref("x0"));
  const body = new BlockNode(range, [new ExprStmtNode(range, call), ret]);
  filter.foldReturnRegisterUses([body]);
  assert(
    "nested return consumes the standalone call exactly once",
    body.statements.length === 1 && ret.expr === call,
  );
}
{
  const call = producer();
  const ret = new ReturnNode([0x1010, 0x1014], ref("x0"));
  const body = new BlockNode(range, [
    new AssignmentNode(range, ref("x0"), call),
    ret,
  ]);
  const cleanup = new BlockNode(range, [
    new ExprStmtNode(range, new CallExpr(range, "consume", [ref("x0")])),
  ]);
  filter.foldReturnRegisterUses([
    new TryNode(range, body, undefined, undefined, cleanup),
  ]);
  assert(
    "a finally read keeps its call assignment after return cleanup",
    body.statements.length === 2 && ret.expr instanceof VarRefExpr,
  );
}

{
  const call = producer(TypeInfo.pointer(TypeInfo.integer(8)));
  const store = new AssignmentNode(
    [0x1004, 0x1008],
    new MemExpr(range, ref("x8")),
    ref("x0"),
  );
  const body: AstNode[] = [
    new ExprStmtNode(range, call),
    store,
    new IfNode([0x1008, 0x100c], ref("x0"), new BlockNode(range, [])),
  ];
  filter.foldCallResultsIntoAssignments(body);
  assert(
    "a store and a following test share a single result definition",
    body[0] instanceof AssignmentNode && body[0].value === call &&
      body[0].target.toString() === "x0" && store.value.toString() === "x0" &&
      countAst(body, (node) => node === call) === 1,
  );
}

// A nested call can consume arithmetic on a previous result even when
// the instruction that set up that argument has already been removed.
for (
  const mode of [
    "nested",
    "simple",
    "other",
    "void",
    "duplicate",
    "join",
    "sibling",
  ]
) {
  const value = producer(
    mode === "void" ? new TypeInfo("void", 0) : TypeInfo.integer(64),
  );
  const size = new BinaryExpr(
    range,
    BinaryOperator.Add,
    ref(mode === "other" ? "x8" : "x0"),
    new ConstExpr(range, 1),
  );
  const alloc = new CallExpr([0x1010, 0x1014], "allocate", [size]);
  const use = new CallExpr(
    [0x1020, 0x1024],
    "initialize",
    mode === "simple" ? [size] : [alloc],
  );
  if (mode === "duplicate") use.args.push(value);
  if (mode === "sibling") {
    use.args.push(new CallExpr([0x1008, 0x100c], "other", []));
  }
  const start: AstNode[] = mode === "join" ? [new GotoNode(range, 0x1020)] : [];
  const first = start.length;
  const stmts = [
    ...start,
    new ExprStmtNode(range, value),
    new ExprStmtNode(use.addrRange, use),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  const anchor = stmts[first];
  assert(
    "argument arithmetic retains the reaching call result: " + mode,
    (anchor instanceof AssignmentNode && anchor.value === value &&
      anchor.target.toString() === "x0") ===
      ["nested", "simple"].includes(mode),
  );
}

for (const barrier of [false, true]) {
  const arm = new BlockNode(range, [new ExprStmtNode(range, producer())]);
  const guarded = new IfNode(
    range,
    new BinaryExpr(
      range,
      BinaryOperator.Ne,
      ref("x0"),
      new ConstExpr(range, 0),
    ),
    arm,
  );
  filter.foldCallResultsIntoAssignments([
    new AssignmentNode(range, ref("x0"), new MemExpr(range, ref("p"))),
    new AssignmentNode(range, ref("x8"), new ConstExpr(range, 4)),
    ...barrier ? [new LabelNode([0x1100, 0x1104], "join")] : [],
    guarded,
    new ReturnNode(range, ref("x0")),
  ]);
  assert(
    "a prior local definition supplies the skipped branch up to a join " +
      barrier,
    arm.statements[0] instanceof AssignmentNode &&
      !!guarded.elseBlock === barrier,
  );
}
