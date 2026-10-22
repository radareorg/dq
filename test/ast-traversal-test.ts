import {
  childStatementLists,
  containsCall,
  countAst,
  forEachStatementList,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  variableReads,
  variableWrite,
  visitAst,
  walkAst,
} from "../src/ast/AstTraversal.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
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
  ProgramNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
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
  constant,
  new EnumConstExpr(range, "One"),
  variable,
  new MemberAccessExpr(range, variable, "field"),
  new ArrayAccessExpr(range, variable, constant),
  new UnaryExpr(range, UnaryOperator.LogicalNot, variable),
  new BinaryExpr(range, BinaryOperator.Add, variable, constant),
  call,
  new CastExpr(range, { name: "int" } as any, variable),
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
  new VariableDeclNode(range, "v", { name: "int" } as any, constant),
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
const fn = new FunctionNode(range, "f", {} as any, body);
const program = new ProgramNode(range, [fn]);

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
  function (this: unknown, node: any) {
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

const metadataCall = new CallExpr(range, "metadata", []);
const carrier = new ConstExpr(range, 0, metadataCall);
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
