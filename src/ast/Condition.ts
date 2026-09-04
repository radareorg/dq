import { AstNode, BinaryExpr, ExprNode, UnaryExpr } from "./HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

const INVERSE: Partial<Record<BinaryOperator, BinaryOperator>> = {
  [BinaryOperator.Eq]: BinaryOperator.Ne,
  [BinaryOperator.Ne]: BinaryOperator.Eq,
  [BinaryOperator.StrictEq]: BinaryOperator.StrictNe,
  [BinaryOperator.StrictNe]: BinaryOperator.StrictEq,
  [BinaryOperator.Lt]: BinaryOperator.Ge,
  [BinaryOperator.Le]: BinaryOperator.Gt,
  [BinaryOperator.Gt]: BinaryOperator.Le,
  [BinaryOperator.Ge]: BinaryOperator.Lt,
};

export function invertComparisonOperator(
  operator: BinaryOperator,
): BinaryOperator | undefined {
  return INVERSE[operator];
}

function directInverse(condition: AstNode): ExprNode | undefined {
  if (
    condition instanceof UnaryExpr &&
    condition.op === UnaryOperator.LogicalNot
  ) return condition.operand;
  if (!(condition instanceof BinaryExpr)) return undefined;
  const operator = invertComparisonOperator(condition.op);
  return operator
    ? new BinaryExpr(
      condition.addrRange,
      operator,
      condition.left,
      condition.right,
      condition.typeInfo,
    )
    : undefined;
}

/** Conservative inversion used when a structured branch requires proof. */
export function invertCondition(
  condition: AstNode,
  allowBooleanCondition = false,
): ExprNode | undefined {
  return directInverse(condition) ??
    (allowBooleanCondition && !(condition instanceof BinaryExpr)
      ? new UnaryExpr(
        condition.addrRange,
        UnaryOperator.LogicalNot,
        condition as ExprNode,
      )
      : undefined);
}

/** Total negation used where retaining the condition is always safe. */
export function negateExpression(condition: ExprNode): ExprNode {
  return directInverse(condition) ??
    new UnaryExpr(condition.addrRange, UnaryOperator.LogicalNot, condition);
}
