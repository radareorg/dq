import { AstKind, AstNode, ExprNode, VarRefExpr } from "./HighLevelAST.ts";

/** Explicit structural schema for AST children; metadata is never traversed. */
const CHILD_KEYS: Partial<Record<AstKind, string[]>> = {
  [AstKind.Program]: ["globals", "functions"],
  [AstKind.Function]: ["body"],
  [AstKind.Block]: ["statements"],
  [AstKind.VariableDecl]: ["initializer"],
  [AstKind.Return]: ["expr"],
  [AstKind.Throw]: ["expr"],
  [AstKind.ExprStmt]: ["expr"],
  [AstKind.Assignment]: ["target", "value"],
  [AstKind.If]: ["condition", "thenBlock", "elseBlock"],
  [AstKind.Loop]: [
    "init",
    "condition",
    "iter",
    "iterationVariable",
    "iterable",
    "body",
  ],
  [AstKind.Switch]: ["expr", "cases"],
  [AstKind.SwitchCase]: ["body"],
  [AstKind.Try]: ["tryBlock", "catchBlock", "finallyBlock"],
  [AstKind.MemberAccess]: ["object"],
  [AstKind.ArrayAccess]: ["array", "index"],
  [AstKind.Unary]: ["operand"],
  [AstKind.Binary]: ["left", "right"],
  [AstKind.Call]: ["callee", "receiver", "args"],
  [AstKind.Cast]: ["expr"],
  [AstKind.Deref]: ["expr"],
  [AstKind.Conditional]: ["condition", "whenTrue", "whenFalse"],
};

type ChildSlot = [Record<string | number, any>, string | number];
function childSlots(node: AstNode): ChildSlot[] {
  const source = node as any;
  const slots: ChildSlot[] = [];
  for (const key of CHILD_KEYS[node.kind] ?? []) {
    const value = source[key];
    if (Array.isArray(value)) {
      value.forEach((_, index) => slots.push([value, index]));
    } else slots.push([source, key]);
  }
  if (node.kind === AstKind.Try) {
    for (const clause of source.catchClauses) slots.push([clause, "body"]);
  }
  return slots.filter(([parent, key]) => parent[key] instanceof AstNode);
}

export function astChildren(node: AstNode): AstNode[] {
  return childSlots(node).map(([parent, key]) => parent[key]);
}

/** Direct mutable statement lists owned by one structural node. */
export function childStatementLists(node: AstNode): AstNode[][] {
  if (node.kind === AstKind.Block) return [(node as any).statements];
  return astChildren(node).flatMap((child) =>
    child.kind === AstKind.Block
      ? [(child as any).statements]
      : child.kind === AstKind.SwitchCase
      ? [(child as any).body.statements]
      : []
  );
}

export function walkAst(
  root: AstNode | readonly AstNode[] | undefined,
  visit: (node: AstNode) => void,
  order: "pre" | "post" = "pre",
): void {
  for (const node of Array.isArray(root) ? root : root ? [root] : []) {
    if (order === "pre") visit(node);
    walkAst(astChildren(node), visit, order);
    if (order === "post") visit(node);
  }
}

export function forEachStatementList(
  root: AstNode,
  visit: (statements: AstNode[]) => void,
  order: "pre" | "post" = "pre",
): void {
  walkAst(root, (node) => {
    if (node.kind === AstKind.Block) visit((node as any).statements);
  }, order);
}

export function someAst(
  root: AstNode | readonly AstNode[] | undefined,
  predicate: (node: AstNode) => boolean,
): boolean {
  const nodes = Array.isArray(root) ? root : root ? [root] : [];
  return nodes.some((node) =>
    predicate(node) || someAst(astChildren(node), predicate)
  );
}

export function isExpressionNode(node: AstNode): node is ExprNode {
  return node.kind >= AstKind.Const && node.kind <= AstKind.EnumConst;
}

/** Post-order expression rewrite over structural fields only. */
export function rewriteExpressions(
  root: AstNode,
  rewrite: (expression: ExprNode) => ExprNode,
): AstNode {
  for (const [parent, key] of childSlots(root)) {
    parent[key] = rewriteExpressions(parent[key], rewrite);
  }
  return isExpressionNode(root) ? rewrite(root) : root;
}

export function countAst(
  root: AstNode | readonly AstNode[] | undefined,
  predicate: (node: AstNode) => boolean,
): number {
  let count = 0;
  walkAst(root, (node) => {
    if (predicate(node)) count++;
  });
  return count;
}

export function containsCall(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(root, (node) => node.kind === AstKind.Call);
}

export function variableReads(
  root: AstNode | readonly AstNode[] | undefined,
  name?: string,
): VarRefExpr[] {
  const reads: VarRefExpr[] = [];
  walkAst(root, (node) => {
    if (node instanceof VarRefExpr && (!name || node.name === name)) {
      reads.push(node);
    }
  });
  return reads;
}

export function replaceVariableReads(
  root: AstNode,
  name: string,
  replacement: (read: VarRefExpr) => ExprNode,
): AstNode {
  return rewriteExpressions(
    root,
    (expression) =>
      expression instanceof VarRefExpr && expression.name === name
        ? replacement(expression)
        : expression,
  );
}
