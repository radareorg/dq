import {
  AssignmentNode,
  BinaryExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { localFacts, walkAst } from "../ast/AstTraversal.ts";
import { booleanValue, isComparisonOperator } from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TestAssignment } from "./TestAssignment.ts";

function sameFallback(a: IfNode, b: IfNode): boolean {
  if (!a.elseBlock || !b.elseBlock) return !a.elseBlock && !b.elseBlock;
  const x = a.elseBlock.statements, y = b.elseBlock.statements;
  if (x.length !== 1 || y.length !== 1) return false;
  const l = x[0], r = y[0];
  return l instanceof AssignmentNode && r instanceof AssignmentNode &&
    !l.indirectStore && !r.indirectStore &&
    l.target instanceof VarRefExpr && r.target instanceof VarRefExpr &&
    l.target.name === r.target.name && booleanValue(l.value) !== undefined &&
    booleanValue(l.value) === booleanValue(r.value);
}

// if (a) { tmp = value; if (tmp op k) work; }
// Keep the write and its conversion on the taken path, including when
// the second test fails and a later statement reads tmp.
export function recoverNestedGuards(fn: FunctionNode) {
  let facts: ReturnType<typeof localFacts> | undefined;
  walkAst(fn.body, (outer) => {
    if (!(outer instanceof IfNode) || !(outer.condition instanceof ExprNode)) {
      return;
    }
    const arm = outer.thenBlock.statements;
    if (arm.length !== 2) return;
    const [set, inner] = arm;
    if (
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof ExprNode) ||
      !(inner instanceof IfNode) || !sameFallback(outer, inner)
    ) return;
    const test = inner.condition;
    if (
      !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
      test.floating || test.floatCompareBits ||
      !(test.right instanceof ConstExpr)
    ) return;
    const read = test.left instanceof CastExpr ? test.left.expr : test.left;
    if (!(read instanceof VarRefExpr) || read.name !== set.target.name) return;
    facts ??= localFacts(fn.body.statements);
    const type = facts.declarations.get(read.name)?.typeInfo;
    if (
      !type || type.isArray || /\bvolatile\b/.test(type.name) ||
      facts.addressTaken.has(read.name)
    ) return;

    const value = new TestAssignment(set.addrRange, set.target, set.value);
    value.typeInfo = type;
    const rhs = cloneAst(test);
    if (rhs.left instanceof CastExpr) rhs.left.expr = value;
    else rhs.left = value;
    outer.condition = new BinaryExpr(
      outer.addrRange,
      BinaryOperator.LogAnd,
      outer.condition,
      rhs,
    );
    outer.thenBlock = inner.thenBlock;
  }, "post");
}
