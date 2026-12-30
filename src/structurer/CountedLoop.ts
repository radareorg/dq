import { TypeInfo } from "../ir/IR.ts";
import { negateExpression } from "../ast/Condition.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BreakNode,
  ConstExpr,
  ContinueNode,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  localFacts,
  someAst,
  variableNames,
} from "../ast/AstTraversal.ts";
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

// A retry path can repeat the work without consuming an item. Rejoin
// the entry guard and the post-decrement latch only for a private copy
// of the count. The retry must not be able to change that copy.
export function recoverRetryCount(fn: FunctionNode) {
  const stmts = fn.body.statements;
  const guard = stmts.at(-2), loop = stmts.at(-1);
  const bare = (n?: AstNode) =>
    n instanceof ReturnNode && !n.expr && !n.flowNull && !n.flowUnreachable;
  if (
    fn.signature.returnType?.name !== "void" || !(guard instanceof IfNode) ||
    guard.elseBlock ||
    guard.thenBlock.statements.length !== 1 ||
    !bare(guard.thenBlock.statements[0]) ||
    !(loop instanceof LoopNode) || loop.loopType !== LoopType.While ||
    loop.init || loop.iter ||
    !(loop.condition instanceof ConstExpr) || loop.condition.value !== 1 ||
    !(guard.condition instanceof BinaryExpr) || guard.condition.op !== "==" ||
    !(guard.condition.left instanceof VarRefExpr) ||
    !(guard.condition.right instanceof ConstExpr) ||
    guard.condition.right.value !== 0 ||
    someAst(stmts, (n) => n instanceof GotoNode || n instanceof LabelNode)
  ) return;
  const tail = loop.body.statements.at(-1);
  if (!(tail instanceof IfNode) || !tail.elseBlock) return;
  for (
    const [consume, retry] of [[tail.thenBlock, tail.elseBlock], [
      tail.elseBlock,
      tail.thenBlock,
    ]]
  ) {
    const step = consume.statements.at(-2), latch = consume.statements.at(-1);
    if (
      !(step instanceof AssignmentNode) || step.indirectStore ||
      !(step.target instanceof VarRefExpr) ||
      !(step.value instanceof BinaryExpr) ||
      step.value.op !== "-" || !(step.value.left instanceof VarRefExpr) ||
      step.value.left.name !== step.target.name ||
      !(step.value.right instanceof ConstExpr) ||
      step.value.right.value !== 1 ||
      !(latch instanceof IfNode) || !(latch.condition instanceof BinaryExpr) ||
      latch.condition.op !== "!=" ||
      !(latch.condition.left instanceof VarRefExpr) ||
      latch.condition.left.name !== step.target.name ||
      !(latch.condition.right instanceof ConstExpr) ||
      latch.condition.right.value !== 0 ||
      latch.thenBlock.statements.length !== 1 ||
      !(latch.thenBlock.statements[0] instanceof ContinueNode) ||
      latch.elseBlock?.statements.length !== 1
    ) continue;
    const exit = latch.elseBlock.statements[0];
    if (!(exit instanceof BreakNode) || exit.loopLabel) continue;
    const count = step.target.name, initial = guard.condition.left.name;
    const facts = localFacts(stmts);
    const decl = facts.declarations.get(count);
    if (
      !decl || !(decl.initializer instanceof VarRefExpr) ||
      decl.initializer.name !== initial ||
      !stmts.slice(0, -2).includes(decl) ||
      !/^u?int(32|64)_t$/.test(decl.typeInfo.name) ||
      !fn.signature.parameters.some((p) =>
        p.name === initial && p.type.size === decl.typeInfo.size &&
        /^u?int(32|64)_t$/.test(p.type.name)
      ) ||
      facts.assigned.has(initial) || facts.addressTaken.has(initial) ||
      facts.addressTaken.has(count) ||
      guard.condition.left.integer?.bits !== decl.typeInfo.size ||
      latch.condition.left.integer?.bits !== decl.typeInfo.size ||
      countAst(stmts, (n) => n instanceof VarRefExpr && n.name === count) !== 3
    ) continue;
    if (
      decl.weakType && step.value.integer?.overflow === "wrap" &&
      step.value.integer.bits === decl.typeInfo.size
    ) {
      decl.typeInfo =
        step.value.left.typeInfo =
        latch.condition.left.typeInfo =
        step.target.typeInfo =
          TypeInfo.integer(decl.typeInfo.size, false);
    }
    loop.condition = latch.condition;
    consume.statements.pop();
    stmts.splice(-2, 1);
    const again = retry.statements.at(-1);
    if (
      again instanceof IfNode && again.condition instanceof ExprNode &&
      again.thenBlock.statements.length === 1 &&
      again.thenBlock.statements[0] instanceof ContinueNode &&
      again.elseBlock?.statements.length === 1 &&
      bare(again.elseBlock.statements[0])
    ) {
      again.condition = negateExpression(again.condition);
      again.thenBlock.statements = [new BreakNode(again.elseBlock.addrRange)];
      again.elseBlock = undefined;
    }
    return;
  }
}
