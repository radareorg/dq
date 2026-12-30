import {
  AstNode,
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  nullishKind,
  UnaryExpr,
} from "./HighLevelAST.ts";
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

const CONNECTIVES = new Set<BinaryOperator>([
  BinaryOperator.LogAnd,
  BinaryOperator.LogOr,
  BinaryOperator.InstanceOf,
]);

export function invertComparisonOperator(
  operator: BinaryOperator,
): BinaryOperator | undefined {
  return INVERSE[operator];
}

/** `==`, `!=`, `<`, `<=`, `>`, `>=` and the strict JavaScript equalities. */
export function isComparisonOperator(operator: BinaryOperator): boolean {
  return INVERSE[operator] !== undefined;
}

/** Decode only canonical boolean bits. The caller supplies the type context. */
export function booleanValue(node: AstNode | undefined): boolean | undefined {
  if (
    !(node instanceof ConstExpr) || node.literalKind || node.address ||
    node.asciiComment !== undefined || node.integerFormat ||
    node.doubleValue !== undefined
  ) return;
  if (node.value === 0 || node.value === 0n) return false;
  if (node.value === 1 || node.value === 1n) return true;
}

/** A null candidate only where the destination admits null. */
export function nullLiteral(node: AstNode | undefined): boolean {
  return nullishKind(node) === "null" || node instanceof ConstExpr && (
        booleanValue(node) === false &&
        !/^(?:float|double|Float|Double)$/.test(node.typeInfo?.name ?? "")
      );
}

export function nullPointer(node: AstNode | undefined): boolean {
  return nullLiteral(node) || node instanceof CastExpr && !node.address &&
      (node.toType.isPointer || node.toType.name.endsWith("*")) &&
      nullLiteral(node.expr);
}

/** Preserve the condition and evaluate it once, including unordered FP tests. */
export function booleanSelection(value: AstNode | undefined) {
  if (!(value instanceof ConditionalExpr)) return;
  const yes = booleanValue(value.whenTrue);
  if (yes !== undefined && booleanValue(value.whenFalse) === !yes) {
    return { condition: value.condition, negated: !yes };
  }
}

/** Integer materialization of a truth-valued comparison. */
export function integerPredicate(
  value: AstNode | undefined,
): BinaryExpr | undefined {
  const match = booleanSelection(value);
  if (!match || match.negated) return;
  const { condition } = match;
  if (
    condition instanceof BinaryExpr && (isComparisonOperator(condition.op) ||
      condition.op === "&&" || condition.op === "||")
  ) return condition;
}

/** Comparisons plus `&&`, `||` and `instanceof`: every truth-valued operator. */
export function isBooleanOperator(operator: BinaryOperator): boolean {
  return isComparisonOperator(operator) || CONNECTIVES.has(operator);
}

/** A comparison, logical connective, or `!` already reads as a boolean. */
export function isBooleanShaped(expr: AstNode): boolean {
  if (expr instanceof BinaryExpr) return isBooleanOperator(expr.op);
  return expr instanceof UnaryExpr && expr.op === UnaryOperator.LogicalNot;
}

function directInverse(condition: AstNode): ExprNode | undefined {
  if (
    condition instanceof UnaryExpr &&
    condition.op === UnaryOperator.LogicalNot
  ) return condition.operand;
  if (!(condition instanceof BinaryExpr)) return undefined;
  if (
    (condition.floating ||
      [condition.left, condition.right].some((operand) =>
        /^(?:float|double)$/.test(operand.typeInfo?.name ?? "")
      )) &&
    [BinaryOperator.Lt, BinaryOperator.Le, BinaryOperator.Gt, BinaryOperator.Ge]
      .includes(condition.op)
  ) return undefined;
  const operator = invertComparisonOperator(condition.op);
  if (!operator) return undefined;
  const inverse = new BinaryExpr(
    condition.addrRange,
    operator,
    condition.left,
    condition.right,
    condition.typeInfo,
  );
  inverse.floatCompareBits = condition.floatCompareBits;
  inverse.integer = condition.integer;
  return inverse;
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
