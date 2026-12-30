import {
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  nullishKind,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isComparisonOperator } from "../ast/Condition.ts";

// A union of possible values at one use. Unknown means insufficient
// evidence, not the JavaScript value undefined. Zero is kept separately
// from other numbers so a strict test can remove just that alternative.
export enum ValueKind {
  Unknown = 1,
  Null = 2,
  Undefined = 4,
  Zero = 8,
  Nonzero = 16,
  String = 32,
  Boolean = 64,
  Missing = 128,
}
export const nullish = ValueKind.Null | ValueKind.Undefined;

export function valueKinds(node: AstNode): number {
  const special = nullishKind(node);
  if (special) return special === "null" ? ValueKind.Null : ValueKind.Undefined;
  if (node instanceof VarRefExpr) return node.flowKinds ?? ValueKind.Unknown;
  if (node instanceof CallExpr && node.callKind === "unknown-value") {
    return ValueKind.Missing;
  }
  if (node instanceof ConstExpr && !node.literalKind && !node.address) {
    if (typeof node.value === "string") return ValueKind.String;
    return node.value === 0 || node.value === 0n
      ? ValueKind.Zero
      : ValueKind.Nonzero;
  }
  if (node instanceof ConditionalExpr) {
    return valueKinds(node.whenTrue) | valueKinds(node.whenFalse);
  }
  if (node instanceof BinaryExpr) {
    if (isComparisonOperator(node.op)) return ValueKind.Boolean;
    if (node.op === "??") {
      const left = valueKinds(node.left);
      return (left & ~nullish) |
        (left & (nullish | ValueKind.Unknown | ValueKind.Missing)
          ? valueKinds(node.right)
          : 0);
    }
  }
  return ValueKind.Unknown;
}

export function mergeKinds(
  inputs: readonly Map<string, number>[],
): Map<string, number> {
  const merged = new Map<string, number>();
  for (const input of inputs) {
    for (const [name, kinds] of input) {
      merged.set(name, (merged.get(name) ?? 0) | kinds);
    }
  }
  for (const [name, kinds] of merged) {
    if (inputs.some((input) => !input.has(name))) {
      merged.set(name, kinds | ValueKind.Unknown);
    }
  }
  return merged;
}

// Only JavaScript's loose null comparison accepts both null and undefined.
// Do not narrow loose comparisons with zero (false and "" also match).
export function narrowKinds(
  condition: AstNode,
  kinds: Map<string, number>,
  taken: boolean,
  javascript: boolean,
) {
  if (!(condition instanceof BinaryExpr)) return;
  const { left, right, op } = condition;
  const strict = op === "===" || op === "!==";
  if (!strict && op !== "==" && op !== "!=") return;
  // The comparison operand can itself be a register containing a literal.
  const singleton = (node: AstNode) => {
    const value = valueKinds(node);
    return value === ValueKind.Null || value === ValueKind.Undefined ||
      (strict && value === ValueKind.Zero);
  };
  const variable = singleton(right)
    ? left
    : singleton(left)
    ? right
    : undefined;
  if (!(variable instanceof VarRefExpr)) return;
  const literal = variable === left ? right : left;
  const match = !strict && javascript ? nullish : valueKinds(literal);
  const old = kinds.get(variable.name) ?? ValueKind.Unknown;
  const equal = taken === (op === "==" || op === "===");
  if (old & ValueKind.Missing) return;
  const next = equal
    ? (old & ValueKind.Unknown ? match : old & match)
    : old & ~match;
  if (next) kinds.set(variable.name, next);
}

export function kindNames(kinds: number): string[] {
  return [
    ValueKind.Null,
    ValueKind.Undefined,
    ValueKind.Zero,
    ValueKind.Nonzero,
    ValueKind.String,
    ValueKind.Boolean,
    ValueKind.Unknown,
    ValueKind.Missing,
  ]
    .filter((bit) => kinds & bit).map((bit) => ValueKind[bit].toLowerCase());
}
