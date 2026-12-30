import {
  AssignmentNode,
  BinaryExpr,
  BreakNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsStateBarrier,
  localFacts,
  variableNames,
} from "../ast/AstTraversal.ts";
import { negateExpression } from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// An assignment in a C loop test retains the destination conversion
// and leaves the last result available after exiting the loop.
class TestAssignment extends AssignmentNode {
  override toString(): string {
    return "(" + this.target.toString() + " = " + this.value.toString() + ")";
  }
}

// A sequence of leading calls, each with a conditional break, is a
// short-circuit test. Keep every call at its original evaluation point.
export function recoverLoopCallGuards(fn: FunctionNode) {
  const stmts = fn.body.statements;
  let facts: ReturnType<typeof localFacts> | undefined;
  for (const loop of stmts) {
    if (
      !(loop instanceof LoopNode) || loop.loopType !== LoopType.While ||
      loop.init || loop.iter ||
      !(loop.condition instanceof ExprNode)
    ) continue;
    const body = loop.body.statements;
    const locals = facts ??= localFacts(stmts);
    const local = (v: VarRefExpr) => {
      const type = locals.declarations.get(v.name)?.typeInfo;
      return type && !type.isArray && !/\bvolatile\b/.test(type.name) &&
        !locals.addressTaken.has(v.name);
    };
    // A pre-test (e.g. node != NULL) must run before the first
    // call and again after each continue, including the last iteration.
    let keep: ExprNode | undefined = loop.condition instanceof ConstExpr &&
        loop.condition.value === 1
      ? undefined
      : loop.condition;
    let i = 0;
    while (i < body.length) {
      let j = i;
      const setup = body[j];
      // A scratch register may hold an argument just before the call
      // overwrites it. Never skip a read of that register by the call.
      const scratch =
        setup instanceof AssignmentNode && setup.value instanceof VarRefExpr &&
          !setup.indirectStore &&
          setup.target instanceof VarRefExpr && local(setup.value) &&
          local(setup.target)
          ? setup.target.name
          : undefined;
      if (scratch) j++;
      const call = body[j++];
      if (
        !(call instanceof AssignmentNode) || call.indirectStore ||
        !(call.target instanceof VarRefExpr) ||
        !local(call.target) || !(call.value instanceof CallExpr) ||
        call.value.typeInfo?.name === "void"
      ) break;
      if (
        scratch && (scratch !== call.target.name || call.value.callee ||
          containsStateBarrier(call.value) ||
          variableNames(call.value).has(scratch))
      ) break;
      let target = call.target;
      let result = new TestAssignment(call.addrRange, target, call.value);
      const copy = body[j];
      if (
        copy instanceof AssignmentNode && !copy.indirectStore &&
        copy.target instanceof VarRefExpr &&
        local(copy.target) && copy.target.name !== target.name &&
        copy.value instanceof VarRefExpr && copy.value.name === target.name
      ) {
        target = copy.target;
        result = new TestAssignment(copy.addrRange, target, result);
        j++;
      }
      const guard = body[j];
      if (
        !(guard instanceof IfNode) || guard.elseBlock ||
        guard.thenBlock.statements.length !== 1
      ) break;
      const stop = guard.thenBlock.statements[0], test = guard.condition;
      if (
        !(stop instanceof BreakNode) || stop.loopLabel ||
        !(test instanceof BinaryExpr) || test.floating ||
        test.floatCompareBits ||
        (test.op !== "==" && test.op !== "!=") ||
        !(test.right instanceof ConstExpr)
      ) break;
      const read = test.left instanceof CastExpr ? test.left.expr : test.left;
      if (!(read instanceof VarRefExpr) || read.name !== target.name) break;
      result.typeInfo = locals.declarations.get(target.name)?.typeInfo ??
        read.typeInfo;
      const comparison = cloneAst(test);
      if (comparison.left instanceof CastExpr) comparison.left.expr = result;
      else comparison.left = result;
      const condition = negateExpression(comparison);
      keep = keep
        ? new BinaryExpr(loop.addrRange, BinaryOperator.LogAnd, keep, condition)
        : condition;
      i = j + 1;
    }
    if (i && keep) {
      loop.condition = keep;
      body.splice(0, i);
    }
  }
}
