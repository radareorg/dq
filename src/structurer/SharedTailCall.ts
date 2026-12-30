import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ExprNode,
  ExprStmtNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsCall,
  localFacts,
  variableNames,
} from "../ast/AstTraversal.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
import { negateExpression } from "../ast/Condition.ts";

// The compiler can duplicate a tail call into each arm of a diamond.
// Move only matching return expressions past the join. Keep all argument
// producers in their original arms unless the same copy can safely sink.
export function shareTailCall(stmts: AstNode[]): void {
  const end = stmts.at(-1);
  if (
    !(end instanceof ReturnNode) || !(end.expr instanceof CallExpr) ||
    end.expr.callee || end.expr.receiver || end.expr.doesNotReturn
  ) return;
  for (let i = stmts.length - 2; i >= 0; i--) {
    const guard = stmts[i];
    if (guard instanceof AssignmentNode || guard instanceof ExprStmtNode) {
      continue;
    }
    if (
      !(guard instanceof IfNode) || guard.elseBlock ||
      !(guard.condition instanceof ExprNode)
    ) return;
    const arm = guard.thenBlock.statements;
    const ret = arm.at(-1);
    if (
      !(ret instanceof ReturnNode) || !(ret.expr instanceof CallExpr) ||
      !sameAstValue(ret.expr, end.expr, "copy")
    ) return;
    const yes = arm.slice(0, -1), no = stmts.slice(i + 1, -1);
    if (
      !yes.every((n) =>
        n instanceof AssignmentNode || n instanceof ExprStmtNode
      )
    ) return;
    const common: AssignmentNode[] = [];
    // A register copy on both paths may precede unrelated stores. Never
    // cross a call, another access to either register or a possible alias.
    const facts = localFacts(stmts);
    const local = (name: string) =>
      facts.declarations.has(name) && !facts.addressTaken.has(name);
    const copy = yes.at(-1);
    if (
      copy instanceof AssignmentNode && !copy.indirectStore &&
      copy.target instanceof VarRefExpr && copy.value instanceof VarRefExpr &&
      local(copy.target.name) && local(copy.value.name)
    ) {
      const dst = copy.target, src = copy.value;
      for (let j = no.length - 1; j >= 0; j--) {
        const n = no[j];
        if (
          n instanceof AssignmentNode && !n.indirectStore &&
          sameAstValue(n.target, dst, "storage") &&
          sameAstValue(n.value, src, "storage")
        ) {
          yes.pop();
          no.splice(j, 1);
          common.push(copy);
          break;
        }
        const used = variableNames(n);
        if (containsCall(n) || used.has(dst.name) || used.has(src.name)) break;
      }
    }
    if (!yes.length && !no.length) return;
    if (!yes.length) guard.condition = negateExpression(guard.condition);
    const block = (body: AstNode[]) =>
      new BlockNode([body[0].addrRange[0], body.at(-1)!.addrRange[1]], body);
    guard.thenBlock = block(yes.length ? yes : no);
    if (yes.length && no.length) guard.elseBlock = block(no);
    stmts.splice(i + 1, stmts.length - i - 2, ...common);
    return;
  }
}
