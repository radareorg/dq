import { AstKind, AstNode } from "./HighLevelAST.ts";

type ChildGetter = (node: any) => AstNode[];
const compact = (nodes: Array<AstNode | undefined>): AstNode[] =>
  nodes.filter((node): node is AstNode => !!node);

/** Explicit structural schema for AST children; metadata is never traversed. */
const CHILDREN: Partial<Record<AstKind, ChildGetter>> = {
  [AstKind.Program]: (n) => [...n.globals, ...n.functions],
  [AstKind.Function]: (n) => [n.body],
  [AstKind.Block]: (n) => [...n.statements],
  [AstKind.VariableDecl]: (n) => compact([n.initializer]),
  [AstKind.Return]: (n) => compact([n.expr]),
  [AstKind.Throw]: (n) => [n.expr],
  [AstKind.ExprStmt]: (n) => [n.expr],
  [AstKind.Assignment]: (n) => [n.target, n.value],
  [AstKind.If]: (n) => compact([n.condition, n.thenBlock, n.elseBlock]),
  [AstKind.Loop]: (n) =>
    compact([
      n.init,
      n.condition,
      n.iter,
      n.iterationVariable,
      n.iterable,
      n.body,
    ]),
  [AstKind.Switch]: (n) => [n.expr, ...n.cases],
  [AstKind.SwitchCase]: (n) => [n.body],
  [AstKind.Try]: (n) =>
    compact([
      n.tryBlock,
      n.catchBlock,
      n.finallyBlock,
      ...n.catchClauses.map((clause: any) => clause.body),
    ]),
  [AstKind.MemberAccess]: (n) => [n.object],
  [AstKind.ArrayAccess]: (n) => [n.array, n.index],
  [AstKind.Unary]: (n) => [n.operand],
  [AstKind.Binary]: (n) => [n.left, n.right],
  [AstKind.Call]: (n) => compact([n.callee, n.receiver, ...n.args]),
  [AstKind.Cast]: (n) => [n.expr],
  [AstKind.Deref]: (n) => [n.expr],
  [AstKind.Conditional]: (n) => [n.condition, n.whenTrue, n.whenFalse],
};

export function astChildren(node: AstNode): AstNode[] {
  return CHILDREN[node.kind]?.(node) ?? [];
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
