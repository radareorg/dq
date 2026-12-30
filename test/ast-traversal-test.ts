import { TypeInfo } from "../src/ir/IR.ts";
import {
  astChildren,
  childStatementLists,
  collectBranchTargets,
  containsCall,
  countAst,
  forEachStatementList,
  gotoSites,
  isExpressionNode,
  localFacts,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  statementTerminates,
  variableReadNames,
  variableReads,
  variableWrite,
  visitAst,
  walkAst,
} from "../src/ast/AstTraversal.ts";
import {
  AbiProjectionExpr,
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  CompositeExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  EnumConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  NullishExpr,
  ProgramNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  TupleAssignmentNode,
  TupleExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 1];
const variable = new VarRefExpr(range, "v");
const constant = new ConstExpr(range, 1);
const call = new CallExpr(range, "f", [variable]);
call.callee = variable;
call.receiver = variable;
const expressions = [
  new NullishExpr(range, "null"),
  constant,
  new EnumConstExpr(range, "One"),
  variable,
  new MemberAccessExpr(range, variable, "field"),
  new ArrayAccessExpr(range, variable, constant),
  new UnaryExpr(range, UnaryOperator.LogicalNot, variable),
  new BinaryExpr(range, BinaryOperator.Add, variable, constant),
  call,
  new CastExpr(range, new TypeInfo("int", 0), variable),
  new MemExpr(range, variable),
  new ConditionalExpr(range, variable, constant, variable),
];
const branch = new IfNode(range, variable, new BlockNode(range));
const loop = new LoopNode(range, LoopType.While, undefined, variable);
const switchCase = new SwitchCase(range, 1, new BlockNode(range));
const protectedRegion = new TryNode(
  range,
  new BlockNode(range),
  "error",
  new BlockNode(range),
  new BlockNode(range),
  [{ kind: "catch", body: new BlockNode(range) }],
);
const body = new BlockNode(range, [
  new VariableDeclNode(range, "v", new TypeInfo("int", 0), constant),
  new TupleAssignmentNode(range, [variable], call),
  new ExprStmtNode(range, new TupleExpr(range, [variable])),
  new ExprStmtNode(
    range,
    new CompositeExpr(range, {
      name: "Pair",
      size: 64,
      isPointer: false,
      isArray: false,
    }, [{
      name: "value",
      value: variable,
    }]),
  ),
  new ExprStmtNode(range, new AbiProjectionExpr(range, variable, 0, "string")),
  new ReturnNode(range, variable),
  new ThrowNode(range, variable),
  new BreakNode(range),
  new ContinueNode(range),
  new LabelNode(range, "label"),
  new GotoNode(range, 1),
  ...expressions.map((expr) => new ExprStmtNode(range, expr)),
  new AssignmentNode(range, variable, constant),
  branch,
  loop,
  new SwitchNode(range, variable, [switchCase]),
  protectedRegion,
]);
const fn = new FunctionNode(range, "f", {
  name: "f",
  returnType: new TypeInfo("void", 0),
  parameters: [],
}, body);
const program = new ProgramNode(range, [fn]);

{
  const jump = new GotoNode(range, 8);
  const inner = new LoopNode(
    range,
    LoopType.While,
    undefined,
    variable,
    undefined,
    new BlockNode(range, [new GotoNode(range, 8)]),
  );
  const select = new SwitchNode(range, variable, [
    new SwitchCase(range, 1, new BlockNode(range, [jump, inner])),
  ]);
  if (
    gotoSites([select], "break").length ||
    gotoSites([select], "continue").length !== 1 ||
    !collectBranchTargets([select], jump).has(8)
  ) throw Error("wrong switch or loop jump binding");
}
const guarded = new SwitchCase(
  range,
  2,
  new BlockNode(range, [body.statements[3]]),
);
guarded.whereCondition = new VarRefExpr(range, "guard");
const nested = new TryNode(
  range,
  new BlockNode(range),
  "e",
  undefined,
  undefined,
  [
    {
      kind: "catch",
      body: new BlockNode(range, [new SwitchNode(range, variable, [guarded])]),
    },
  ],
);
const ordered: AstNode[] = [];
function readChildren(node: AstNode) {
  astChildren(node).forEach(readChildren);
  if (isExpressionNode(node)) ordered.push(node);
}
readChildren(nested);
const rewriteOrder: AstNode[] = [];
rewriteExpressions(nested, (expression) => {
  rewriteOrder.push(expression);
  return expression;
});
assert(
  "read and rewrite order agree through catch bodies, guards and composite fields",
  ordered.length === 4 && ordered[1] === guarded.whereCondition &&
    rewriteOrder.length === ordered.length &&
    ordered.every((node, i) => rewriteOrder[i] === node),
);

const visited = new Set<AstKind>();
walkAst(program, (node) => visited.add(node.kind));
const kinds = Object.values(AstKind).filter((kind): kind is AstKind =>
  typeof kind === "number"
);
assert(
  "the structural schema reaches every AstKind",
  kinds.every((kind) => visited.has(kind)),
);
const dispatched = new Set<AstKind>();
const visitor = Object.fromEntries(kinds.map((kind) => [
  `visit${kind === AstKind.Deref ? "Mem" : AstKind[kind]}`,
  function (this: unknown, node: AstNode) {
    assert("visitor method retains its receiver", this === visitor);
    dispatched.add(node.kind);
  },
]));
visitAst(program, visitor);
assert(
  "visitor dispatch covers every structural node kind",
  kinds.every((kind) => dispatched.has(kind)),
);
assert(
  "try traversal exposes ordinary and clause-specific statement lists",
  childStatementLists(protectedRegion).length === 4,
);

const order: AstKind[] = [];
forEachStatementList(body, (statements) => {
  order.push(statements === body.statements ? AstKind.Program : AstKind.Block);
}, "post");
assert(
  "post-order statement traversal visits the root list last",
  order.at(-1) === AstKind.Program,
);

const rootStatements: AstNode[] = [branch];
let rootListVisited = false;
forEachStatementList(rootStatements, (statements) => {
  rootListVisited ||= statements === rootStatements;
});
assert("statement traversal accepts a mutable root list", rootListVisited);

for (const order of ["pre", "post"] as const) {
  const expected: AstNode[][] = [];
  walkAst(program, (node) => {
    if (node instanceof BlockNode) expected.push(node.statements);
  }, order);
  const visited: AstNode[][] = [];
  forEachStatementList(program, (list) => visited.push(list), order);
  assert(
    `statement traversal matches the structural ${order}-order walk`,
    visited.length === expected.length &&
      visited.every((list, i) => list === expected[i]),
  );
}

const metadataCall = new CallExpr(range, "metadata", []);
const carrier = new ConstExpr(
  range,
  0,
  Object.assign(new TypeInfo("int", 0), { metadataCall }),
);
assert(
  "metadata fields are excluded from structural queries",
  !someAst(carrier, (node) => node.kind === AstKind.Call),
);

assert(
  "common queries detect calls and collect only structural variable reads",
  containsCall(body) && variableReads(body, "v").length > 0,
);
const replaceRoot = new BinaryExpr(
  range,
  BinaryOperator.Add,
  new VarRefExpr(range, "replaceMe"),
  new VarRefExpr(range, "keepMe"),
);
replaceVariableReads(replaceRoot, "replaceMe", () => new ConstExpr(range, 7));
let assignmentTargetVisited = false;
const assignment = new AssignmentNode(range, variable, constant);
assert(
  "plain assignments and declarations expose the same write shape",
  variableWrite(assignment)?.name === "v" &&
    variableWrite(body.statements[0])?.name === "v",
);
rewriteExpressions(assignment, (expression, parent, key) => {
  assignmentTargetVisited ||= parent === assignment && key === "target";
  return expression;
});
assert(
  "rewrites expose structural parent slots for context-sensitive consumers",
  assignmentTargetVisited,
);
replaceVariableReads(assignment, "v", () => new ConstExpr(range, 9));
assert(
  "variable-read replacement preserves a plain assignment target",
  assignment.target === variable && variableReads(assignment, "v").length === 0,
);
const memberStore = new AssignmentNode(
  range,
  new MemberAccessExpr(range, new VarRefExpr(range, "base"), "field"),
  constant,
);
replaceVariableReads(memberStore, "base", () => new ConstExpr(range, 9));
assert(
  "store-target base expressions remain replaceable reads",
  (memberStore.target as MemberAccessExpr).object.kind === AstKind.Const,
);
assert(
  "variable replacement and node counting share the explicit schema",
  variableReads(replaceRoot, "replaceMe").length === 0 &&
    variableReads(replaceRoot, "keepMe").length === 1 &&
    countAst(replaceRoot, (node) => node.kind === AstKind.Const) === 1,
);

const sparseArgs: AstNode[] = [];
const firstArg = new ConstExpr(range, 2);
const lastArg = new ConstExpr(range, 3);
sparseArgs[1] = firstArg;
sparseArgs[3] = { kind: AstKind.Const } as AstNode;
sparseArgs[5] = lastArg;
const orderedCall = new CallExpr(range, "ordered", sparseArgs);
orderedCall.callee = new VarRefExpr(range, "callee");
orderedCall.receiver = new VarRefExpr(range, "receiver");
const directChildren = astChildren(orderedCall);
assert(
  "direct children preserve schema order and exclude array holes and nonnodes",
  directChildren.length === 4 &&
    directChildren[0] === orderedCall.callee &&
    directChildren[1] === orderedCall.receiver &&
    directChildren[2] === firstArg && directChildren[3] === lastArg,
);
directChildren.pop();
assert(
  "direct-child results do not expose the source argument array",
  orderedCall.args[5] === lastArg && astChildren(orderedCall).length === 4,
);
const argumentKeys: Array<string | number | undefined> = [];
walkAst(orderedCall, (node, parent, key) => {
  if (node === firstArg || node === lastArg) {
    assert(
      "argument callbacks retain their array parent",
      parent === sparseArgs,
    );
    argumentKeys.push(key);
  }
});
assert(
  "array callback keys retain original indices across holes and nonnodes",
  argumentKeys.join(",") === "1,5",
);

const tryChildren = astChildren(protectedRegion);
const tryLists = childStatementLists(protectedRegion);
assert(
  "try children retain ordinary blocks before clause bodies",
  tryChildren[0] === protectedRegion.tryBlock &&
    tryChildren[1] === protectedRegion.catchBlock &&
    tryChildren[2] === protectedRegion.finallyBlock &&
    tryChildren[3] === protectedRegion.catchClauses[0].body &&
    tryLists.every((statements, index) =>
      statements === (tryChildren[index] as BlockNode).statements
    ),
);
let clauseParentSeen = false;
walkAst(protectedRegion, (node, parent, key) => {
  if (node === protectedRegion.catchClauses[0].body) {
    clauseParentSeen = parent === protectedRegion.catchClauses[0] &&
      key === "body";
  }
});
assert("catch-clause callbacks retain the clause parent", clauseParentSeen);

const firstChild = new ConstExpr(range, 1);
const replacedChild = new ConstExpr(range, 2);
const replacementChild = new ConstExpr(range, 3);
const parentAppend = new ConstExpr(range, 4);
const childAppend = new ConstExpr(range, 5);
const mutableBlock = new BlockNode(range, [firstChild, replacedChild]);
const walked: AstNode[] = [];
walkAst(mutableBlock, (node) => {
  walked.push(node);
  if (node === mutableBlock) mutableBlock.statements.push(parentAppend);
  if (node === firstChild) {
    mutableBlock.statements[1] = replacementChild;
    mutableBlock.statements.push(childAppend);
  }
});
assert(
  "walks include parent edits, reread scheduled slots and omit later appends",
  walked.length === 4 && walked[0] === mutableBlock &&
    walked[1] === firstChild && walked[2] === replacementChild &&
    walked[3] === parentAppend,
);
const rewriteLeft = new ConstExpr(range, 6);
const rewriteRight = new ConstExpr(range, 7);
const rewriteReplacement = new ConstExpr(range, 8);
const rewriteRoot = new BinaryExpr(
  range,
  BinaryOperator.Add,
  rewriteLeft,
  rewriteRight,
);
const rewritten: AstNode[] = [];
rewriteExpressions(rewriteRoot, (node) => {
  rewritten.push(node);
  if (node === rewriteLeft) rewriteRoot.right = rewriteReplacement;
  return node;
});
assert(
  "post-order rewrites observe later sibling replacements before the parent",
  rewritten.length === 3 && rewritten[0] === rewriteLeft &&
    rewritten[1] === rewriteReplacement && rewritten[2] === rewriteRoot,
);

const readsInOrder = new BlockNode(range, [
  new AssignmentNode(
    range,
    new VarRefExpr(range, "destination"),
    new BinaryExpr(
      range,
      BinaryOperator.Add,
      new VarRefExpr(range, "source"),
      new VarRefExpr(range, "source"),
    ),
  ),
  new AssignmentNode(
    range,
    new MemExpr(range, new VarRefExpr(range, "address")),
    new VarRefExpr(range, "destination"),
  ),
]);
assert(
  "read names deduplicate in encounter order and retain store-address reads",
  [...variableReadNames(readsInOrder)].join(",") ===
    "source,address,destination",
);

const targets = [new VarRefExpr(range, "destination")];
const sharedTargetCall = new CallExpr(range, "f", targets);
const seenCalls: CallExpr[] = [];
const readNames = variableReadNames([
  sharedTargetCall,
  new TupleAssignmentNode(range, targets, new VarRefExpr(range, "source")),
], (call) => seenCalls.push(call));
assert(
  "read collection excludes shared tuple targets and visits calls once",
  [...readNames].join(",") === "source" &&
    seenCalls.length === 1 && seenCalls[0] === sharedTargetCall,
);

{
  const body = new BlockNode(range, [
    new TupleAssignmentNode(
      range,
      [new VarRefExpr(range, "output")],
      new VarRefExpr(range, "input"),
    ),
  ]);
  const facts = localFacts(body);
  assert(
    "tuple stores distinguish assigned locals from reads",
    facts.assigned.has("output") && !facts.assigned.has("input") &&
      facts.referenced.has("input"),
  );
}

{
  const range: [number, number] = [8, 12];
  const save = new AssignmentNode(
    range,
    new VarRefExpr(range, "tmp"),
    new ConstExpr(range, 7),
  );
  const ret = new ReturnNode(range, new VarRefExpr(range, "tmp"));
  const arm = (label: number | string, ...body: AstNode[]) =>
    new SwitchCase(range, label, new BlockNode(range, body));
  const ends = (...cases: SwitchCase[]) =>
    statementTerminates(
      new SwitchNode(range, new VarRefExpr(range, "x"), cases),
    );
  if (
    !ends(arm(1, save), arm(2), arm("default", ret)) ||
    ends(arm(1, save, new BreakNode(range)), arm("default", ret)) ||
    ends(arm(1, save), arm(2, ret)) || ends(arm("default", ret), arm(1, save))
  ) {
    throw Error("nonempty switch fallthrough must reach an explicit exit");
  }
  console.log("PASS switch termination through nonempty fallthrough");
}
