import {
  AssignmentNode,
  AstKind,
  AstNode,
  AstVisitor,
  CallExpr,
  ExprNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "./HighLevelAST.ts";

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
  visit: (
    node: AstNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ) => void,
  order: "pre" | "post" = "pre",
): void {
  const walk = (
    node: AstNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ): void => {
    if (order === "pre") visit(node, parent, key);
    for (const [childParent, childKey] of childSlots(node)) {
      walk(childParent[childKey], childParent, childKey);
    }
    if (order === "post") visit(node, parent, key);
  };
  for (const node of Array.isArray(root) ? root : root ? [root] : []) {
    walk(node);
  }
}

/** Traverse structural children using the same visitor dispatch as accept(). */
export function visitAst(
  root: AstNode,
  visitor: AstVisitor,
  order: "pre" | "post" = "pre",
): void {
  walkAst(root, (node) => node.accept(visitor), order);
}

export function forEachStatementList(
  root: AstNode | AstNode[],
  visit: (statements: AstNode[]) => void,
  order: "pre" | "post" = "pre",
): void {
  if (Array.isArray(root) && order === "pre") visit(root);
  walkAst(root, (node) => {
    if (node.kind === AstKind.Block) visit((node as any).statements);
  }, order);
  if (Array.isArray(root) && order === "post") visit(root);
}

export function statementLists(root: AstNode): AstNode[][] {
  const lists: AstNode[][] = [];
  forEachStatementList(root, (list) => lists.push(list));
  return lists;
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

/** Unmodeled machine effects may observe and replace any register or memory. */
export function containsOpaqueEffect(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(
    root,
    (node) => node instanceof CallExpr && node.callKind === "opaque-effect",
  );
}

export function isExpressionNode(node: AstNode): node is ExprNode {
  return node.kind >= AstKind.Const && node.kind <= AstKind.EnumConst;
}

/** Post-order expression rewrite over structural fields only. */
export function rewriteExpressions(
  root: AstNode,
  rewrite: (
    expression: ExprNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ) => ExprNode,
): AstNode {
  const visit = (
    node: AstNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ): AstNode => {
    for (const [childParent, childKey] of childSlots(node)) {
      childParent[childKey] = visit(
        childParent[childKey],
        childParent,
        childKey,
      );
    }
    return isExpressionNode(node) ? rewrite(node, parent, key) : node;
  };
  return visit(root);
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

/** Address expression stored through by a dereference-shaped assignment. */
export function storeAddressExpression(target: ExprNode): ExprNode | undefined {
  if (target instanceof MemExpr) return target.expr;
  return target instanceof UnaryExpr && String(target.op) === "*"
    ? target.operand
    : undefined;
}

export interface VariableWrite {
  name: string;
  value?: AstNode;
}

/** Plain local/register write represented by an assignment or declaration. */
export function variableWrite(node: AstNode): VariableWrite | undefined {
  if (node instanceof AssignmentNode && node.target instanceof VarRefExpr) {
    return { name: node.target.name, value: node.value };
  }
  return node instanceof VariableDeclNode
    ? { name: node.name, value: node.initializer }
    : undefined;
}

export function variableReads(
  root: AstNode | readonly AstNode[] | undefined,
  name?: string,
): VarRefExpr[] {
  const reads: VarRefExpr[] = [];
  walkAst(root, (node, parent, key) => {
    if (
      node instanceof VarRefExpr && (!name || node.name === name) &&
      !((parent as AstNode)?.kind === AstKind.Assignment && key === "target")
    ) {
      reads.push(node);
    }
  });
  return reads;
}

export function variableReadNames(
  root: AstNode | readonly AstNode[] | undefined,
): Set<string> {
  return new Set(variableReads(root).map((read) => read.name));
}

export function replaceVariableReads(
  root: AstNode,
  name: string,
  replacement: (read: VarRefExpr) => ExprNode,
): AstNode {
  return rewriteExpressions(
    root,
    (expression, parent, key) =>
      expression instanceof VarRefExpr && expression.name === name &&
        !((parent as AstNode)?.kind === AstKind.Assignment && key === "target")
        ? replacement(expression)
        : expression,
  );
}
