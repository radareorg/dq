import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  cloneAst,
  ExprNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsCall,
  forEachBranchTarget,
  forEachStatementList,
  localFacts,
  machineReads,
} from "../ast/AstTraversal.ts";
import {
  booleanValue,
  isBooleanShaped,
  negateExpression,
} from "../ast/Condition.ts";

// A short-circuit expression can need statements on the second path.
// Store its first bit in the result register only if the second path
// overwrites that register before reading it.
export function recoverGuardedBits(stmts: AstNode[], arch: ArchModel) {
  const incoming = new Map<number, number>();
  forEachBranchTarget(
    stmts,
    (t) => incoming.set(t, (incoming.get(t) ?? 0) + 1),
  );
  if (!incoming.size) return;
  const escaped = localFacts(stmts).addressTaken;
  const matches = (jump: AstNode | undefined, label: AstNode | undefined) =>
    jump instanceof GotoNode && label instanceof LabelNode &&
    jump.label === label.name &&
    label.name === labelNameForAddr(jump.target) &&
    incoming.get(jump.target) === 1;
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i < list.length; i++) {
      const first = list[i];
      if (
        !(first instanceof IfNode) || first.elseBlock || first.swiftPattern ||
        !(first.condition instanceof ExprNode) ||
        !isBooleanShaped(first.condition)
      ) continue;
      const arm = first.thenBlock.statements;
      let setup: AstNode[],
        test: AstNode | undefined,
        zero: AstNode,
        one: AstNode,
        end: number;
      const skip = arm.length === 1 && arm[0] instanceof GotoNode;
      if (skip) {
        // if (p) goto zero; work; if (q) { zero: r=0; } else r=1;
        end = i + 1;
        while (list[end] instanceof AssignmentNode) end++;
        test = list[end];
        if (
          !(test instanceof IfNode) || test.thenBlock.statements.length !== 2 ||
          !matches(arm[0], test.thenBlock.statements[0]) ||
          test.elseBlock?.statements.length !== 1
        ) continue;
        setup = list.slice(i + 1, end);
        zero = test.thenBlock.statements[1];
        one = test.elseBlock.statements[0];
      } else {
        // if (p) { work; if (q) { r=1; goto done; } } r=0; done:
        test = arm.at(-1);
        if (
          !(test instanceof IfNode) || test.elseBlock ||
          test.thenBlock.statements.length !== 2 ||
          !matches(test.thenBlock.statements[1], list[i + 2])
        ) continue;
        setup = arm.slice(0, -1);
        one = test.thenBlock.statements[0];
        zero = list[i + 1];
        end = i + 2;
      }
      if (
        test.swiftPattern || !(test.condition instanceof ExprNode) ||
        !isBooleanShaped(test.condition) ||
        !(zero instanceof AssignmentNode && one instanceof AssignmentNode) ||
        zero.indirectStore || one.indirectStore ||
        booleanValue(zero.value) !== false ||
        booleanValue(one.value) !== true ||
        !(zero.target instanceof VarRefExpr &&
          one.target instanceof VarRefExpr) ||
        zero.target.name !== one.target.name
      ) continue;
      const name = zero.target.name, start = setup[0];
      if (
        !arch.isRegister(name) || escaped.has(name) ||
        !setup.every((s) => s instanceof AssignmentNode) ||
        !(start instanceof AssignmentNode) || start.indirectStore ||
        !(start.target instanceof VarRefExpr) || start.target.name !== name ||
        containsCall(start) ||
        arch.isRead(name, new Set(machineReads(start, arch)))
      ) continue;
      const value = skip ? negateExpression(first.condition) : first.condition;
      const second = skip ? negateExpression(test.condition) : test.condition;
      if (!isBooleanShaped(value) || !isBooleanShaped(second)) continue;
      const set = new AssignmentNode(first.addrRange, zero.target, value);
      setup.push(
        new AssignmentNode(
          test.addrRange,
          one.target,
          second,
        ),
      );
      first.condition = cloneAst(zero.target);
      first.thenBlock = new BlockNode(first.thenBlock.addrRange, setup);
      list.splice(i, end - i + 1, set, first);
      i++;
    }
  }, "post");
}
