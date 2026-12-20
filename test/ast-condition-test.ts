import {
  invertComparisonOperator,
  invertCondition,
  isBooleanOperator,
  isBooleanShaped,
  isComparisonOperator,
  negateExpression,
} from "../src/ast/Condition.ts";
import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { sameAstValue } from "../src/ast/ValueEquality.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 1];
const variable = new VarRefExpr(range, "value");
const strict = new BinaryExpr(
  range,
  BinaryOperator.StrictEq,
  variable,
  new ConstExpr(range, 0),
);
assert(
  "comparison inversion includes strict equality",
  invertComparisonOperator(BinaryOperator.StrictEq) ===
      BinaryOperator.StrictNe &&
    (invertCondition(strict) as BinaryExpr)?.op === BinaryOperator.StrictNe,
);

const logicalNot = new UnaryExpr(
  range,
  UnaryOperator.LogicalNot,
  variable,
);
assert(
  "double logical negation unwraps its operand",
  negateExpression(logicalNot) === variable,
);

const arithmetic = new BinaryExpr(
  range,
  BinaryOperator.Add,
  variable,
  new ConstExpr(range, 1),
);
assert(
  "conservative and total negation retain their distinct policies",
  invertCondition(arithmetic) === undefined &&
    negateExpression(arithmetic) instanceof UnaryExpr,
);

assert(
  "boolean shape covers comparisons, connectives, and logical not",
  isBooleanShaped(strict) && isBooleanShaped(logicalNot) &&
    isBooleanShaped(
      new BinaryExpr(range, BinaryOperator.LogAnd, strict, variable),
    ) &&
    !isBooleanShaped(arithmetic) && !isBooleanShaped(variable) &&
    isComparisonOperator(BinaryOperator.Ge) &&
    !isComparisonOperator(BinaryOperator.LogOr) &&
    isBooleanOperator(BinaryOperator.InstanceOf) &&
    !isBooleanOperator(BinaryOperator.And),
);

const ordered = new BinaryExpr(
  range,
  BinaryOperator.Lt,
  variable,
  new ConstExpr(range, 0),
);
ordered.floating = true;
const negated = negateExpression(ordered);
assert(
  "negating a floating relation preserves the unordered NaN case",
  invertCondition(ordered) === undefined &&
    negated instanceof UnaryExpr && negated.operand === ordered,
);

const later = new VarRefExpr([2, 3], "value");
assert(
  "separate reads share storage but not provenance",
  !sameAstValue(variable, later) && sameAstValue(variable, later, "storage"),
);
const first = new CallExpr(range, "cleanup", [variable]),
  second = new CallExpr(range, "cleanup", [later]);
first.targetAddr = 1;
second.targetAddr = 2;
assert(
  "same displayed handler name with a different target is not a copy",
  !sameAstValue(first, second, "copy"),
);
second.targetAddr = 1;
assert(
  "matched cleanup calls are copies but not interchangeable values",
  sameAstValue(first, second, "copy") && !sameAstValue(first, second),
);
assert(
  "negative zero retains its sign",
  !sameAstValue(new ConstExpr(range, -0), new ConstExpr(range, 0)),
);
