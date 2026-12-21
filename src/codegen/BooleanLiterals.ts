import type { AstNode, ExprNode } from "../ast/HighLevelAST.ts";
import { booleanSelection, booleanValue } from "../ast/Condition.ts";

/** Only for boolean destinations. Each language supplies its own truth test. */
export function renderBoolean(
  value: AstNode | undefined,
  condition: (node: ExprNode) => string,
) {
  const bit = booleanValue(value);
  if (bit !== undefined) return String(bit);
  const match = booleanSelection(value);
  if (!match) return;
  const text = condition(match.condition);
  return match.negated ? `!(${text})` : text;
}
