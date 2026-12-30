import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  ConstExpr,
  ContinueNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { localFacts, someAst, variableNames } from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// Compilers can split a counted loop into a positive trip-count guard
// and an equality test at the latch. A unit step from zero must reach
// the bound without wrapping when the counter is at least as wide.
export function recoverCountedLoops(fn: FunctionNode): void {
  const stmts = fn.body.statements;
  const facts = localFacts(stmts);
  const stable = (name: string) =>
    !facts.addressTaken.has(name) && !facts.assigned.has(name);
  const variable = (n: AstNode, name: string) =>
    n instanceof VarRefExpr && n.name === name;
  for (const [index, guard] of stmts.entries()) {
    if (
      !(guard instanceof IfNode) || guard.elseBlock ||
      guard.thenBlock.statements.length !== 2
    ) continue;
    const test = guard.condition;
    const [init, loop] = guard.thenBlock.statements;
    if (
      !(test instanceof BinaryExpr) || test.op !== BinaryOperator.Gt ||
      !(test.left instanceof VarRefExpr) ||
      !(test.right instanceof ConstExpr) || test.right.value !== 0 ||
      !(init instanceof AssignmentNode) || init.indirectStore ||
      !(init.target instanceof VarRefExpr) ||
      !(init.value instanceof ConstExpr) || init.value.value !== 0 ||
      !(loop instanceof LoopNode) || loop.loopType !== LoopType.DoWhile ||
      loop.init || loop.iter ||
      !(loop.condition instanceof BinaryExpr) ||
      loop.condition.op !== BinaryOperator.Ne
    ) continue;
    const limit = test.left.name, counter = init.target.name;
    const arg = fn.signature.parameters.find((p) => p.name === limit);
    const local = facts.declarations.get(counter);
    if (
      !arg || !stable(limit) || !local ||
      !stmts.slice(0, index).includes(local) ||
      !/^int(8|16|32|64)_t$/.test(arg.type.name) ||
      !/^int(8|16|32|64)_t$/.test(local.typeInfo.name) ||
      local.typeInfo.size < arg.type.size || facts.addressTaken.has(counter) ||
      variableNames(stmts.slice(index + 1)).has(counter)
    ) continue;
    const { left, right } = loop.condition;
    const bound = variable(left, counter)
      ? right
      : variable(right, counter)
      ? left
      : undefined;
    if (!(bound instanceof VarRefExpr)) continue;
    if (bound.name !== limit) {
      const copy = facts.declarations.get(bound.name);
      if (
        !copy?.initializer || !stmts.slice(0, index).includes(copy) ||
        !variable(copy.initializer, limit) || !stable(copy.name) ||
        copy.typeInfo.size < arg.type.size ||
        !/^int(8|16|32|64)_t$/.test(copy.typeInfo.name)
      ) continue;
    }
    // An early increment may move to the latch only when no other
    // statement observes the counter, including on an early exit.
    const body = loop.body.statements;
    const i = body.findIndex((n) =>
      n instanceof AssignmentNode && variable(n.target, counter)
    );
    const step = body[i];
    if (
      !(step instanceof AssignmentNode) || step.indirectStore ||
      !(step.value instanceof BinaryExpr) ||
      step.value.op !== BinaryOperator.Add ||
      !variable(step.value.left, counter) ||
      !(step.value.right instanceof ConstExpr) ||
      step.value.right.value !== 1 ||
      someAst(body, (n) => n instanceof ContinueNode) ||
      variableNames(body.filter((_, k) => k !== i), true).has(counter)
    ) continue;
    body.splice(i, 1);
    loop.loopType = LoopType.For;
    loop.init = init;
    loop.condition = new BinaryExpr(
      test.addrRange,
      BinaryOperator.Lt,
      init.target,
      test.left,
    );
    loop.iter = step;
    stmts[index] = loop;
  }
}
