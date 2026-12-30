import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsCall,
  forEachStatementList,
  localFacts,
  variableNames,
} from "../ast/AstTraversal.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
import { negateExpression } from "../ast/Condition.ts";

// The compiler can duplicate a tail call into each arm of a diamond.
// Move only matching return expressions past the join. Keep all argument
// producers in their original arms unless the same copy can safely sink.
export function shareTailCall(stmts: AstNode[], arch?: ArchModel): void {
  const end = stmts.at(-1);
  if (
    !(end instanceof ReturnNode) || !(end.expr instanceof CallExpr) ||
    end.synthetic || end.flowNull || end.flowUnreachable ||
    end.expr.callee || end.expr.receiver || end.expr.doesNotReturn
  ) return;
  for (let i = stmts.length - 2; i >= 0; i--) {
    const guard = stmts[i];
    if (guard instanceof AssignmentNode || guard instanceof ExprStmtNode) {
      continue;
    }
    if (!(guard instanceof IfNode)) return;
    if (
      guard.elseBlock || guard.swiftPattern ||
      !(guard.condition instanceof ExprNode)
    ) continue;
    const arm = guard.thenBlock.statements;
    const ret = arm.at(-1);
    if (
      !(ret instanceof ReturnNode) || !(ret.expr instanceof CallExpr) ||
      ret.synthetic || ret.flowNull || ret.flowUnreachable ||
      !sameAstValue(ret.expr, end.expr, "copy")
    ) continue;
    const yes = arm.slice(0, -1), no = stmts.slice(i + 1, -1);
    if (
      !yes.every((n) =>
        n instanceof AssignmentNode || n instanceof ExprStmtNode
      )
    ) return;
    const common: AstNode[] = [];
    // Inlining a jump to the epilogue may duplicate the call immediately
    // before it. Rejoin copies from the same instruction. Leave work in
    // at least one arm so the condition is still evaluated.
    const left = yes.at(-1), right = no.at(-1);
    if (
      (yes.length > 1 || no.length > 1) &&
      left instanceof ExprStmtNode && right instanceof ExprStmtNode &&
      left.addrRange[0] === right.addrRange[0] &&
      left.expr instanceof CallExpr && right.expr instanceof CallExpr &&
      !left.expr.doesNotReturn && !right.expr.doesNotReturn &&
      left.expr.callKind !== "unknown-value" &&
      sameAstValue(left.expr, right.expr, "copy")
    ) {
      common.push(left);
      yes.pop();
      no.pop();
    }
    // A register copy on both paths may precede unrelated stores. Never
    // cross a call, another access to either register or a possible alias.
    const facts = localFacts(stmts);
    // Register names are available before declaration recovery. Check
    // all overlapping views at both stages, including address escapes.
    const uses = (name: string, names: ReadonlySet<string>) =>
      names.has(name) || arch?.isRegister(name) && arch.isRead(name, names);
    const local = (name: string) =>
      (facts.declarations.has(name) || arch?.isRegister(name)) &&
      !uses(name, facts.addressTaken);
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
          common.unshift(copy);
          break;
        }
        if (n instanceof IfNode) break;
        const used = variableNames(n);
        if (containsCall(n) || uses(dst.name, used) || uses(src.name, used)) {
          break;
        }
      }
    }
    if (!yes.length && !no.length) return;
    if (!yes.length) guard.condition = negateExpression(guard.condition);
    const block = (body: AstNode[]) =>
      new BlockNode([body[0].addrRange[0], body.at(-1)!.addrRange[1]], body);
    guard.thenBlock = block(yes.length ? yes : no);
    if (yes.length && no.length) guard.elseBlock = block(no);
    stmts.splice(i + 1, stmts.length - i - 2, ...common);
    // The newly formed diamond is itself work that a preceding
    // guard can skip on the way to this same tail call.
  }
}

// A guard that jumps to the final return can acquire a copy of that
// return during region inlining. Guard just the intervening work instead.
export function shareReturnGuard(body: AstNode[]) {
  forEachStatementList(body, (list) => {
    const end = list.at(-1);
    if (!(end instanceof ReturnNode) || !(end.expr instanceof VarRefExpr)) {
      return;
    }
    let i = list.length - 2;
    while (
      i >= 0 &&
      (list[i] instanceof AssignmentNode || list[i] instanceof ExprStmtNode)
    ) i--;
    const guard = list[i];
    if (
      i === list.length - 2 || !(guard instanceof IfNode) || guard.elseBlock ||
      !(guard.condition instanceof ExprNode) ||
      guard.swiftPattern || end.synthetic || end.flowUnreachable || end.flowNull
    ) return;
    const arm = guard.thenBlock.statements;
    const early = arm.at(-1);
    if (
      !(early instanceof ReturnNode) || early.synthetic ||
      early.flowUnreachable || early.flowNull ||
      !(early.expr instanceof VarRefExpr) ||
      !sameAstValue(early.expr, end.expr, "storage")
    ) return;
    // Register ABIs often copy a saved result into the return register
    // just before both exits. Share the copy as well as the return.
    if (arm.length === 2) {
      const a = arm[0], b = list.at(-2);
      if (
        !(a instanceof AssignmentNode && b instanceof AssignmentNode) ||
        a.indirectStore || b.indirectStore ||
        !(a.target instanceof VarRefExpr && b.target instanceof VarRefExpr) ||
        !(a.value instanceof VarRefExpr && b.value instanceof VarRefExpr) ||
        a.target.name !== early.expr.name ||
        !sameAstValue(a.target, b.target, "storage") ||
        !sameAstValue(a.value, b.value, "storage")
      ) return;
    } else if (arm.length !== 1) return;
    const count = list.length - i - 1 - arm.length;
    if (count <= 0) return;
    const work = list.splice(i + 1, count);
    guard.condition = negateExpression(guard.condition);
    guard.thenBlock = new BlockNode([
      work[0].addrRange[0],
      work.at(-1)!.addrRange[1],
    ], work);
  }, "post");
}

// Both sides perform work and return the same integer. Keep the updates
// in their original arms and give the continuation a single return.
export function shareConstantReturns(body: AstNode[]) {
  forEachStatementList(body, (list) => {
    const end = list.at(-1);
    if (
      !(end instanceof ReturnNode) || end.synthetic ||
      !(end.expr instanceof ConstExpr) ||
      typeof end.expr.value !== "number" || end.expr.address ||
      end.expr.literalKind ||
      end.expr.doubleValue !== undefined ||
      !Number.isSafeInteger(end.expr.value)
    ) return;
    const update = (s: AstNode) =>
      s instanceof AssignmentNode || s instanceof ExprStmtNode;
    let i = list.length - 2;
    while (i >= 0 && update(list[i])) i--;
    const guard = list[i];
    if (
      i === list.length - 2 || !(guard instanceof IfNode) || guard.elseBlock ||
      guard.swiftPattern
    ) return;
    const arm = guard.thenBlock.statements, early = arm.at(-1);
    if (
      arm.length < 2 || !(early instanceof ReturnNode) || early.synthetic ||
      !(early.expr instanceof ConstExpr) ||
      early.expr.doubleValue !== undefined ||
      !sameAstValue(early.expr, end.expr) || !arm.slice(0, -1).every(update)
    ) return;
    const work = list.splice(i + 1, list.length - i - 2);
    guard.elseBlock = new BlockNode([
      work[0].addrRange[0],
      work.at(-1)!.addrRange[1],
    ], work);
    arm.pop();
  }, "post");
}

// A shared register epilogue may hide distinct status returns. Only
// distribute a return if every arm ends in a representable local write.
export function exposeStatusReturns(stmts: AstNode[]) {
  const end = stmts.at(-1), root = stmts.at(-2);
  if (
    !(end instanceof ReturnNode) || !(end.expr instanceof VarRefExpr) ||
    end.synthetic || end.flowNull || end.flowUnreachable ||
    !(root instanceof IfNode)
  ) return;
  const name = end.expr.name;
  const facts = localFacts(stmts);
  const local = facts.declarations.get(name);
  if (
    !local || !stmts.includes(local) || facts.addressTaken.has(name) ||
    !/^(?:u?int(?:32|64)_t|int)$/.test(local.typeInfo.name)
  ) return;
  const leaves = new Map<BlockNode, ConstExpr>();
  const collect = (block: BlockNode): boolean => {
    const last = block.statements.at(-1);
    if (last instanceof IfNode) {
      return !!last.elseBlock && collect(last.thenBlock) &&
        collect(last.elseBlock);
    }
    if (
      !(last instanceof AssignmentNode) || last.indirectStore ||
      !(last.target instanceof VarRefExpr) || last.target.name !== name ||
      !(last.value instanceof ConstExpr) || last.value.address ||
      last.value.literalKind ||
      typeof last.value.value !== "number" ||
      !Number.isInteger(last.value.value) ||
      last.value.value < 0 || last.value.value > 0x7fffffff
    ) return false;
    leaves.set(block, last.value);
    return true;
  };
  if (
    !root.elseBlock || !collect(root.thenBlock) || !collect(root.elseBlock) ||
    new Set([...leaves.values()].map((v) => v.value)).size < 2 ||
    ![...leaves.keys()].some((b) => b.statements.length > 1)
  ) return;
  for (const [block, val] of leaves) {
    const last = block.statements.at(-1)!;
    block.statements.splice(-1, 1, new ReturnNode(last.addrRange, val));
  }
  stmts.pop();
}
