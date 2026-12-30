import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ContinueNode,
  ExprNode,
  IfNode,
  LoopNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst, walkAst } from "../ast/AstTraversal.ts";
import { negateExpression } from "../ast/Condition.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// Duplicating a loop path can copy a sequence of local updates. Limit
// sharing to equal expressions, without memory accesses or calls.
function sameUpdates(a: AstNode[], b: AstNode[]) {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x instanceof AssignmentNode && y instanceof AssignmentNode &&
      !x.indirectStore && !y.indirectStore &&
      x.target instanceof VarRefExpr && y.target instanceof VarRefExpr &&
      sameAstValue(x.target, y.target, "storage") &&
      sameAstValue(x.value, y.value, "storage");
  });
}

function sameExit(a: BlockNode, b: BlockNode) {
  const x = a.statements.at(-1), y = b.statements.at(-1);
  return x instanceof ReturnNode && y instanceof ReturnNode &&
    !x.synthetic && !y.synthetic && !x.flowNull && !y.flowNull &&
    !x.flowUnreachable && !y.flowUnreachable &&
    x.expr && y.expr && sameAstValue(x.expr, y.expr, "storage") &&
    sameUpdates(a.statements.slice(0, -1), b.statements.slice(0, -1));
}

// The loop emitter cuts back edges at continues. Rejoin paths that
// left through the same return or advanced through the same latch.
export function recoverLoopPaths(stmts: AstNode[]) {
  walkAst(stmts, (loop) => {
    if (!(loop instanceof LoopNode)) return;
    const body = loop.body.statements;
    const tail = body.at(-1);
    if (
      !(tail instanceof IfNode) || !(tail.condition instanceof ExprNode) ||
      tail.swiftPattern || tail.elseBlock?.statements.length !== 1
    ) return;
    const inner = tail.elseBlock.statements[0];
    if (
      !(inner instanceof IfNode) || !(inner.condition instanceof ExprNode) ||
      inner.swiftPattern || !inner.elseBlock
    ) return;
    const invert = sameExit(tail.thenBlock, inner.elseBlock);
    if (!invert && !sameExit(tail.thenBlock, inner.thenBlock)) return;
    const step = (invert ? inner.thenBlock : inner.elseBlock).statements;
    if (
      !(step.at(-1) instanceof ContinueNode) ||
      !step.slice(0, -1).every((n) => n instanceof AssignmentNode)
    ) return;
    tail.condition = new BinaryExpr(
      tail.addrRange,
      BinaryOperator.LogOr,
      tail.condition,
      invert ? negateExpression(inner.condition) : inner.condition,
    );
    tail.elseBlock = undefined;
    const updates = step.slice(0, -1);
    if (!updates.length) return;
    for (let i = body.length - 2; i >= 0; i--) {
      const guard = body[i];
      if (
        !(guard instanceof IfNode) || guard.elseBlock || guard.swiftPattern ||
        !(guard.condition instanceof ExprNode)
      ) continue;
      const arm = guard.thenBlock.statements;
      if (
        !(arm.at(-1) instanceof ContinueNode) ||
        !sameUpdates(arm.slice(0, -1), updates)
      ) continue;
      const work = body.slice(i + 1);
      if (
        someAst(
          work,
          (n) => n instanceof LoopNode || n instanceof ContinueNode,
        ) ||
        work.some((n) => !(n instanceof AssignmentNode || n === tail))
      ) break;
      guard.condition = negateExpression(guard.condition);
      guard.thenBlock = new BlockNode(
        [work[0].addrRange[0], tail.addrRange[1]],
        work,
      );
      body.splice(i + 1);
      break;
    }
    body.push(...updates);
  }, "post");
}
