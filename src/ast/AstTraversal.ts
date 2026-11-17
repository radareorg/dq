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
  [AstKind.Tuple]: ["values"],
  [AstKind.Composite]: ["fields"],
  [AstKind.AbiProjection]: ["value"],
  [AstKind.TupleAssignment]: ["targets", "value"],
};
const NO_CHILD_KEYS: readonly string[] = [];

type ChildSlot = [Record<string | number, any>, string | number];
function childSlots(node: AstNode): ChildSlot[] {
  const source = node as any;
  const slots: ChildSlot[] = [];
  for (const key of CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS) {
    const value = source[key];
    if (Array.isArray(value)) {
      for (let index = 0, length = value.length; index < length; index++) {
        if (value[index] instanceof AstNode) slots.push([value, index]);
      }
    } else if (value instanceof AstNode) slots.push([source, key]);
  }
  if (node.kind === AstKind.Try) {
    for (const clause of source.catchClauses) {
      if (clause.body instanceof AstNode) slots.push([clause, "body"]);
    }
  }
  if (node.kind === AstKind.Composite) {
    for (const field of source.fields) {
      if (field.value instanceof AstNode) slots.push([field, "value"]);
    }
  }
  // Keep a snapshot of slots, not values: callbacks may replace a later child,
  // but children appended after this snapshot are not part of this walk.
  return slots;
}

export function astChildren(node: AstNode): AstNode[] {
  const source = node as any;
  const children: AstNode[] = [];
  for (const key of CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS) {
    const value = source[key];
    if (Array.isArray(value)) {
      for (let index = 0, length = value.length; index < length; index++) {
        if (value[index] instanceof AstNode) children.push(value[index]);
      }
    } else if (value instanceof AstNode) children.push(value);
  }
  if (node.kind === AstKind.Try) {
    for (const clause of source.catchClauses) {
      if (clause.body instanceof AstNode) children.push(clause.body);
    }
  }
  if (node.kind === AstKind.Composite) {
    for (const field of source.fields) {
      if (field.value instanceof AstNode) children.push(field.value);
    }
  }
  return children;
}

/** Direct mutable statement lists owned by one structural node. */
export function childStatementLists(node: AstNode): AstNode[][] {
  if (node.kind === AstKind.Block) return [(node as any).statements];
  const lists: AstNode[][] = [];
  for (const child of astChildren(node)) {
    if (child.kind === AstKind.Block) lists.push((child as any).statements);
    else if (child.kind === AstKind.SwitchCase) {
      lists.push((child as any).body.statements);
    }
  }
  return lists;
}

// Walkers keep an explicit stack: optimized code folds long dependency chains
// into expressions deep enough to overflow the small QuickJS native stack.
interface WalkFrame {
  node: AstNode;
  parent?: Record<string | number, any>;
  key?: string | number;
  slots: ChildSlot[];
  next: number;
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
  const stack: WalkFrame[] = [];
  const enter = (
    node: AstNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ): void => {
    if (order === "pre") visit(node, parent, key);
    stack.push({ node, parent, key, slots: childSlots(node), next: 0 });
  };
  for (const node of Array.isArray(root) ? root : root ? [root] : []) {
    enter(node);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.next < top.slots.length) {
        const [childParent, childKey] = top.slots[top.next++];
        enter(childParent[childKey], childParent, childKey);
        continue;
      }
      stack.pop();
      if (order === "post") visit(top.node, top.parent, top.key);
    }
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
  const stack = Array.isArray(root) ? [...root].reverse() : root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (predicate(node)) return true;
    const children = astChildren(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return false;
}

/** CPU operations and unmodeled effects constrain motion and state substitution. */
export function containsStateBarrier(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(
    root,
    (node) =>
      node instanceof CallExpr &&
      (node.callKind === "opaque-effect" || node.callKind === "system-effect"),
  );
}

export function isExpressionNode(node: AstNode): node is ExprNode {
  return node.kind >= AstKind.Const && node.kind <= AstKind.EnumConst ||
    [AstKind.Tuple, AstKind.Composite, AstKind.AbiProjection].includes(
      node.kind,
    );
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
  const stack: WalkFrame[] = [
    { node: root, slots: childSlots(root), next: 0 },
  ];
  for (;;) {
    const top = stack[stack.length - 1];
    if (top.next < top.slots.length) {
      const [parent, key] = top.slots[top.next++];
      const node = parent[key];
      stack.push({ node, parent, key, slots: childSlots(node), next: 0 });
      continue;
    }
    stack.pop();
    const result = isExpressionNode(top.node)
      ? rewrite(top.node, top.parent, top.key)
      : top.node;
    if (stack.length === 0) return result;
    top.parent![top.key!] = result;
  }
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

/** Calls and device accesses must not be duplicated or removed as pure values. */
export function containsObservableEffect(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(
    root,
    (node) =>
      node instanceof CallExpr && !node.functionSummary?.effects ||
      node instanceof MemExpr && !!node.hardwareRegister,
  );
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
  const tupleTargets = new Set<object>();
  walkAst(root, (node) => {
    if (node.kind === AstKind.TupleAssignment) {
      tupleTargets.add((node as any).targets);
    }
  });
  walkAst(root, (node, parent, key) => {
    if (
      node instanceof VarRefExpr && (!name || node.name === name) &&
      !((parent as AstNode)?.kind === AstKind.Assignment && key === "target") &&
      !tupleTargets.has(parent as object)
    ) {
      reads.push(node);
    }
  });
  return reads;
}

export function variableReadNames(
  root: AstNode | readonly AstNode[] | undefined,
): Set<string> {
  const names = new Set<string>();
  const tupleTargets = new Set<object>();
  walkAst(root, (node) => {
    if (node.kind === AstKind.TupleAssignment) {
      tupleTargets.add((node as any).targets);
    }
  });
  walkAst(root, (node, parent, key) => {
    if (
      node instanceof VarRefExpr &&
      !((parent as AstNode)?.kind === AstKind.Assignment && key === "target") &&
      !tupleTargets.has(parent as object)
    ) {
      names.add(node.name);
    }
  });
  return names;
}

export function replaceVariableReads(
  root: AstNode,
  name: string,
  replacement: (read: VarRefExpr) => ExprNode,
): AstNode {
  const tupleTargets = new Set<object>();
  walkAst(root, (node) => {
    if (node.kind === AstKind.TupleAssignment) {
      tupleTargets.add((node as any).targets);
    }
  });
  return rewriteExpressions(
    root,
    (expression, parent, key) =>
      expression instanceof VarRefExpr && expression.name === name &&
        !((parent as AstNode)?.kind === AstKind.Assignment &&
          key === "target") &&
        !tupleTargets.has(parent as object)
        ? replacement(expression)
        : expression,
  );
}
