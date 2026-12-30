import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  CallExpr,
  ConstExpr,
  LoopNode,
  MemberAccessExpr,
  MemExpr,
  NullishExpr,
  nullishKind,
  ReturnNode,
  TupleAssignmentNode,
  VarRefExpr,
  walkAst,
} from "./AST.ts";

type Root = AstNode | readonly AstNode[];

/** Collect matching occurrences in preorder, retaining the original nodes. */
function collect<T extends AstNode>(
  root: Root,
  match: (node: AstNode) => node is T,
): T[] {
  const result: T[] = [];
  walkAst(root, (node) => {
    if (match(node)) result.push(node);
  });
  return result;
}

/** An omitted name includes indirect calls. */
export function calls(root: Root, name?: string) {
  return collect(
    root,
    (n): n is CallExpr =>
      n instanceof CallExpr &&
      (name === undefined || (!n.callee && n.func === name)),
  );
}

export function constants(root: Root, value?: ConstExpr["value"]) {
  return collect(
    root,
    (n): n is ConstExpr =>
      n instanceof ConstExpr && !nullishKind(n) &&
      (value === undefined || n.value === value),
  );
}

export function nullishLiterals(root: Root, kind?: NullishExpr["literalKind"]) {
  return collect(root, (node): node is NullishExpr | ConstExpr => {
    const literal = nullishKind(node);
    return literal !== undefined && (kind === undefined || kind === literal);
  });
}

export function variables(root: Root, name?: string) {
  return collect(
    root,
    (n): n is VarRefExpr =>
      n instanceof VarRefExpr && (name === undefined || n.name === name),
  );
}

export function assignments(root: Root) {
  return collect(
    root,
    (n): n is AssignmentNode | TupleAssignmentNode =>
      n instanceof AssignmentNode || n instanceof TupleAssignmentNode,
  );
}

export function memory(root: Root) {
  return collect(
    root,
    (n): n is MemExpr | ArrayAccessExpr | MemberAccessExpr =>
      n instanceof MemExpr || n instanceof ArrayAccessExpr ||
      n instanceof MemberAccessExpr,
  );
}

export function loops(root: Root) {
  return collect(root, (n): n is LoopNode => n instanceof LoopNode);
}

export function returns(root: Root) {
  return collect(root, (n): n is ReturnNode => n instanceof ReturnNode);
}
