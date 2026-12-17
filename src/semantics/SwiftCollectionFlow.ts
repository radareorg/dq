import {
  type AddrRange,
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CompositeExpr,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { negateExpression } from "../ast/Condition.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";

export function coalesce(value: ExprNode, fallback: ExprNode) {
  return new BinaryExpr(
    value.addrRange,
    Op.Coalesce,
    value,
    fallback,
    swiftStringTypeInfo(),
  );
}

// -O can unroll a fixed-size comparison completely. Only replace checks that
// cover every byte exactly once after an exact-length guard on that array.
export function foldSwiftByteEquality(body: AstNode[]) {
  const last = body.at(-1);
  if (
    !(last instanceof ReturnNode) || !(last.expr instanceof BinaryExpr) ||
    last.expr.op !== Op.Eq || !(last.expr.left instanceof ArrayAccessExpr)
  ) return;
  const array = last.expr.left.array;
  if (
    !(array instanceof VarRefExpr) || !(array.typeInfo instanceof TypeInfo) ||
    array.typeInfo.name !== "[UInt8]"
  ) return;
  const fields: { value: ConstExpr }[] = [];
  let test = last.expr;
  for (let i = body.length - 2; i >= 0; i--) {
    const access = test.left, value = test.right;
    if (
      !(access instanceof ArrayAccessExpr) || access.array !== array ||
      !(access.index instanceof ConstExpr) ||
      typeof access.index.value !== "number" ||
      !(value instanceof ConstExpr) || typeof value.value !== "number" ||
      !Number.isInteger(value.value) || value.value < 0 || value.value > 255
    ) return;
    fields.unshift({ value });
    const guard = body[i];
    if (
      !(guard instanceof IfNode) || guard.elseBlock ||
      guard.thenBlock.statements.length !== 1 ||
      !(guard.condition instanceof BinaryExpr) || guard.condition.op !== Op.Ne
    ) return;
    const stop = guard.thenBlock.statements[0];
    if (
      !(stop instanceof ReturnNode) || !(stop.expr instanceof ConstExpr) ||
      stop.expr.value !== 0
    ) return;
    test = guard.condition;
    if (access.index.value === 0) {
      if (
        !(test.left instanceof MemberAccessExpr) ||
        test.left.member !== "count" ||
        test.left.object !== array || !(test.right instanceof ConstExpr) ||
        test.right.value !== fields.length
      ) return;
      const r: AddrRange = [guard.addrRange[0], last.addrRange[1]];
      body.splice(
        i,
        body.length - i,
        new ReturnNode(
          r,
          new BinaryExpr(
            r,
            Op.Eq,
            array,
            new CompositeExpr(r, array.typeInfo, fields),
            TypeInfo.boolean(),
          ),
        ),
      );
      return;
    }
    if (
      !(test.left instanceof ArrayAccessExpr) ||
      !(test.left.index instanceof ConstExpr) ||
      test.left.index.value !== access.index.value - 1
    ) return;
  }
}

function exits(body: AstNode[]) {
  const end = body.at(-1);
  return end instanceof ExprStmtNode && end.expr instanceof CallExpr &&
    end.expr.doesNotReturn;
}

// Path evaluation visits a shared join with each incoming set of values.
// Share its statements again only when *both* their origins and the recovered
// operands agree. A terminating default arm does not flow into the join.
function sharedTail(arms: AstNode[][]): AstNode[] {
  const tail: AstNode[] = [];
  if (arms.length < 2) return tail;
  while (arms[0].length) {
    const last = arms[0].at(-1)!;
    if (
      !arms.every((a) =>
        a.at(-1)?.addrRange[0] === last.addrRange[0] &&
        JSON.stringify(a.at(-1)) === JSON.stringify(last)
      )
    ) break;
    for (const arm of arms) arm.pop();
    tail.unshift(last);
  }
  return tail;
}

// A chain of equalities must be testing the very same count value. A second
// getter, a different array, or an intervening statement ends the chain.
function countSwitch(first: IfNode): AstNode[] | undefined {
  const arms = new Map<number, AstNode[]>();
  let count: ExprNode | undefined, rest: AstNode[] = [first];
  while (rest.length === 1 && rest[0] instanceof IfNode) {
    const branch: IfNode = rest[0];
    const c = branch.condition;
    if (
      !(c instanceof BinaryExpr) || !branch.elseBlock ||
      (c.op !== Op.Eq && c.op !== Op.Ne) ||
      !(c.left instanceof MemberAccessExpr) || c.left.member !== "count" ||
      count && c.left !== count || !(c.right instanceof ConstExpr) ||
      typeof c.right.value !== "number" || arms.has(c.right.value)
    ) break;
    count = c.left;
    const yes = branch.thenBlock.statements, no = branch.elseBlock.statements;
    arms.set(c.right.value, c.op === Op.Eq ? yes : no);
    rest = c.op === Op.Eq ? no : yes;
  }
  if (!count || arms.size < 2) return;
  const r = first.addrRange;
  const cases = [...arms].sort(([a], [b]) => a - b).map(([label, arm]) =>
    new SwitchCase(r, label, new BlockNode(r, structureCollectionFlow(arm)))
  );
  cases.push(
    new SwitchCase(
      r,
      "default",
      new BlockNode(r, structureCollectionFlow(rest)),
    ),
  );
  const live = cases.map((c) => c.body.statements).filter((a) => !exits(a));
  const tail = sharedTail(live);
  for (const c of cases) {
    const arm = c.body.statements;
    if (!(arm.at(-1) instanceof ReturnNode)) arm.push(new BreakNode(r));
  }
  return [new SwitchNode(r, count, cases), ...tail];
}

function branchFlow(
  r: AddrRange,
  test: ExprNode,
  yes: AstNode[],
  no: AstNode[],
) {
  const tail = sharedTail([yes, no]);
  const a = yes[0], b = no[0];
  if (
    test instanceof BinaryExpr && test.op === Op.Eq &&
    test.right instanceof VarRefExpr && test.right.name === "nil" &&
    yes.length === 1 && no.length === 1 &&
    a instanceof AssignmentNode && b instanceof AssignmentNode &&
    a.target instanceof VarRefExpr && b.target instanceof VarRefExpr &&
    a.target.name === b.target.name && b.value === test.left &&
    a.value instanceof ExprNode
  ) {
    return [
      new AssignmentNode(r, a.target, coalesce(test.left, a.value)),
      ...tail,
    ];
  }
  if (yes.length === 1 && a instanceof ContinueNode) {
    return [
      new IfNode(r, negateExpression(test), new BlockNode(r, no)),
      ...tail,
    ];
  }
  if (no.length === 1 && b instanceof ContinueNode) {
    return [new IfNode(r, test, new BlockNode(r, yes)), ...tail];
  }
  // Prefer the short, terminal arm first. Keep a shared tail outside both.
  if (!yes.length || exits(no) && !exits(yes)) {
    [yes, no] = [no, yes];
    test = negateExpression(test);
  }
  const branch = new IfNode(r, test, new BlockNode(r, yes));
  if (exits(yes) || yes.at(-1) instanceof ReturnNode) {
    return [branch, ...no, ...tail];
  }
  if (no.length) branch.elseBlock = new BlockNode(r, no);
  return [branch, ...tail];
}

export function structureCollectionFlow(stmts: AstNode[]): AstNode[] {
  const result: AstNode[] = [];
  for (const stmt of stmts) {
    if (stmt instanceof LoopNode) {
      const body = structureCollectionFlow(stmt.body.statements);
      if (body.at(-1) instanceof ContinueNode) body.pop();
      stmt.body.statements = body;
    }
    if (stmt instanceof IfNode && stmt.elseBlock) {
      result.push(
        ...(countSwitch(stmt) ?? branchFlow(
          stmt.addrRange,
          stmt.condition as ExprNode,
          structureCollectionFlow(stmt.thenBlock.statements),
          structureCollectionFlow(stmt.elseBlock.statements),
        )),
      );
    } else result.push(stmt);
  }
  return result;
}
