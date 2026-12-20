// Read-only views of branch shapes for renderers with expression-valued branches.
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  ConditionalExpr,
  ExprNode,
  IfNode,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  VarRefExpr,
} from "./HighLevelAST.ts";
import { invertCondition } from "./Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

function endsWithValue(body: AstNode[]) {
  const last = body.at(-1);
  return last instanceof ThrowNode ||
    (last instanceof ReturnNode && !!last.expr);
}

/** Consecutive returning guards and a final value. Keep labels and jumps visible. */
export function returnGuardChain(statements: AstNode[], start: number) {
  const chain: IfNode[] = [];
  let index = start;
  while (statements[index] instanceof IfNode) {
    const guard = statements[index] as IfNode;
    if (guard.elseBlock || !endsWithValue(guard.thenBlock.statements)) break;
    chain.push(guard);
    index++;
  }
  if (chain.length < 2) return;
  let tail = statements.slice(index);
  if (
    !endsWithValue(tail) ||
    tail.some((stmt) =>
      stmt.kind === AstKind.Label || stmt.kind === AstKind.Goto
    )
  ) return;
  // `if (!c) { X }; Y` as the final guard reads better as `c -> Y; else -> X`
  // when X is a throw or the tail is a single value.
  const last = chain[chain.length - 1];
  const lastBody = last.thenBlock.statements;
  const positive = positiveCondition(last.condition as ExprNode);
  if (
    positive &&
    (lastBody.length === 1 && lastBody[0].kind === AstKind.Throw ||
      tail.length === 1)
  ) {
    const flipped = new IfNode(
      last.addrRange,
      positive,
      new BlockNode(last.addrRange, tail),
    );
    chain[chain.length - 1] = flipped;
    tail = lastBody;
  }
  // A final `return if (c) A else B` continues the chain as two arms.
  for (let guard = 0; guard < 8; guard++) {
    if (tail.length !== 1 || tail[0].kind !== AstKind.Return) break;
    const value = (tail[0] as ReturnNode).expr;
    if (value?.kind !== AstKind.Conditional) break;
    const conditional = value as ConditionalExpr;
    const arm = new IfNode(
      tail[0].addrRange,
      conditional.condition,
      new BlockNode(tail[0].addrRange, [
        new ReturnNode(tail[0].addrRange, conditional.whenTrue),
      ]),
    );
    chain.push(arm);
    tail = [new ReturnNode(tail[0].addrRange, conditional.whenFalse)];
  }

  return { chain, tail, end: statements.length - 1 };
}

/** `!(a == b)` / `a != b` as `a == b`, else undefined. */
function positiveCondition(condition: ExprNode): ExprNode | undefined {
  if (
    condition instanceof BinaryExpr && condition.op === BinaryOperator.LogAnd
  ) {
    const left = positiveCondition(condition.left);
    const right = positiveCondition(condition.right);
    if (!left || !right) return;
    const positive = new BinaryExpr(
      condition.addrRange,
      BinaryOperator.LogOr,
      left,
      right,
      condition.typeInfo,
    );
    positive.javaType = "boolean";
    return positive;
  }
  const inverse = invertCondition(condition);
  if (!(inverse instanceof BinaryExpr) || inverse.op !== BinaryOperator.Eq) {
    return;
  }
  if (condition instanceof BinaryExpr) inverse.javaType = condition.javaType;
  return inverse;
}

/** Stop at an else block containing additional statements. */
export function elseIfChain(stmt: AstNode) {
  const chain: IfNode[] = [];
  let next: AstNode | undefined = stmt;
  while (next instanceof IfNode) {
    chain.push(next);
    const body: AstNode[] | undefined = next.elseBlock?.statements;
    next = body?.length === 1 ? body[0] : undefined;
  }
  return chain.length >= 2 ? chain : undefined;
}

/** All non-throwing paths must assign the same local. Empty labels share
 * the following arm, so the final label must have a body. */
export function commonSwitchAssignment(n: SwitchNode) {
  if (!n.exhaustive && !n.cases.some((branch) => branch.label === "default")) {
    return;
  }
  if (!n.cases.at(-1)?.body.statements.length) return;
  let first: { name: string; value: ExprNode } | undefined;
  for (const branch of n.cases) {
    const body = branch.body.statements;
    if (!body.length) continue;
    if (
      body.length > 2 || (body.length === 2 && body[1].kind !== AstKind.Break)
    ) return;
    const write = body[0];
    if (write instanceof ThrowNode) continue;
    if (
      !(write instanceof AssignmentNode) ||
      !(write.target instanceof VarRefExpr)
    ) return;
    const name = write.target.name;
    if (!name || (first && name !== first.name)) return;
    first ??= { name, value: write.value as ExprNode };
  }
  return first;
}
