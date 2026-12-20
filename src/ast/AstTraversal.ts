import { UnaryOperator } from "../ir/IRTypes.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  AstVisitor,
  BlockNode,
  CallExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LoopNode,
  MemExpr,
  SwitchNode,
  TryNode,
  TupleAssignmentNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "./HighLevelAST.ts";

/** Include indirect destinations when deciding which statement entries are live. */
export function collectBranchTargets(stmts: AstNode[]): Set<number> {
  const targets = new Set<number>();
  walkAst(stmts, (n) => {
    if (n instanceof GotoNode) targets.add(n.target);
    if (n instanceof CallExpr && n.branchTargets) {
      for (const target of n.branchTargets) targets.add(target);
    }
  });
  return targets;
}

/** Continues bound to this loop, including those in handlers and switches. */
export function hasLoopContinue(body: BlockNode): boolean {
  const visit = (node: AstNode): boolean =>
    node.kind === AstKind.Continue ||
    (!(node instanceof LoopNode) && astChildren(node).some(visit));
  return visit(body);
}

export function statementSequence(node?: AstNode): AstNode[] {
  return node instanceof BlockNode ? node.statements : node ? [node] : [];
}

/** An explicit exit from the function, including non-returning intrinsics. */
export function isFunctionExit(stmt: AstNode | undefined): boolean {
  return stmt?.kind === AstKind.Return || stmt?.kind === AstKind.Throw ||
    stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr &&
      stmt.expr.doesNotReturn === true;
}

/** Whether all paths transfer control before the next statement. */
export function statementTerminates(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (isFunctionExit(node) || node.kind === AstKind.Goto) return true;
  if (node.kind === AstKind.Block) {
    return statementTerminates((node as BlockNode).statements.at(-1));
  }
  if (node.kind === AstKind.If) {
    const conditional = node as IfNode;
    return !!conditional.elseBlock &&
      statementTerminates(conditional.thenBlock) &&
      statementTerminates(conditional.elseBlock);
  }
  if (node.kind === AstKind.Switch) {
    const { cases, exhaustive } = node as SwitchNode;
    if (!exhaustive && !cases.some((item) => item.label === "default")) {
      return false;
    }
    let nextTerminates = false;
    for (let i = cases.length - 1; i >= 0; i--) {
      const body = cases[i].body.statements;
      const terminates: boolean = body.length > 0
        ? statementTerminates(body.at(-1))
        : nextTerminates;
      if (!terminates) return false;
      nextTerminates = terminates;
    }
    return cases.length > 0;
  }
  if (node.kind === AstKind.Try) {
    const protectedRegion = node as TryNode;
    if (
      protectedRegion.finallyBlock &&
      statementTerminates(protectedRegion.finallyBlock)
    ) {
      return true;
    }
    return statementTerminates(protectedRegion.tryBlock) &&
      (!protectedRegion.catchBlock ||
        statementTerminates(protectedRegion.catchBlock));
  }
  return false;
}

/** Explicit structural schema for AST children; metadata is never traversed. */
export const CHILD_KEYS: Readonly<Partial<Record<AstKind, readonly string[]>>> =
  {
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
    [AstKind.SwitchCase]: ["whereCondition", "body"],
    [AstKind.Try]: ["tryBlock", "catchBlock", "finallyBlock", "catchClauses"],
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

type ChildParent = Record<string | number, any>;
type ChildKey = string | number;

function appendChildSlots(
  node: AstNode,
  parents: ChildParent[],
  keys: ChildKey[],
): void {
  const source = node as any;
  const childKeys = CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS;
  for (let i = 0; i < childKeys.length; i++) {
    const key = childKeys[i];
    const value = source[key];
    if (Array.isArray(value)) {
      for (let index = 0, length = value.length; index < length; index++) {
        if (!(value[index] instanceof AstNode)) continue;
        parents.push(value);
        keys.push(index);
      }
    } else if (value instanceof AstNode) {
      parents.push(source);
      keys.push(key);
    }
  }
  if (node.kind === AstKind.Try) {
    for (const clause of source.catchClauses) {
      if (!(clause.body instanceof AstNode)) continue;
      parents.push(clause);
      keys.push("body");
    }
  }
  if (node.kind === AstKind.Composite) {
    for (const field of source.fields) {
      if (!(field.value instanceof AstNode)) continue;
      parents.push(field);
      keys.push("value");
    }
  }
}

function appendChildren(node: AstNode, children: AstNode[]): void {
  const source = node as any;
  const keys = CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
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
}

export function astChildren(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  appendChildren(node, children);
  return children;
}

function appendStatementList(
  child: AstNode | undefined,
  lists: AstNode[][],
): void {
  const kind = child?.kind;
  if (kind !== AstKind.Block && kind !== AstKind.SwitchCase) return;
  if (!(child instanceof AstNode)) return;
  lists.push(
    kind === AstKind.Block
      ? (child as any).statements
      : (child as any).body.statements,
  );
}

/** Direct mutable statement lists owned by one structural node. */
export function childStatementLists(node: AstNode): AstNode[][] {
  if (node.kind === AstKind.Block) return [(node as any).statements];
  const lists: AstNode[][] = [];
  const source = node as any;
  const keys = CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS;
  for (let index = 0; index < keys.length; index++) {
    const value = source[keys[index]];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        appendStatementList(value[i], lists);
      }
    } else appendStatementList(value, lists);
  }
  if (node.kind === AstKind.Try) {
    for (const clause of source.catchClauses) {
      appendStatementList(clause.body, lists);
    }
  } else if (node.kind === AstKind.Composite) {
    for (const field of source.fields) {
      appendStatementList(field.value, lists);
    }
  }
  return lists;
}

// Walkers keep an explicit stack: optimized code folds long dependency chains
// into expressions deep enough to overflow the small QuickJS native stack.
interface WalkFrame {
  node: AstNode;
  parent?: ChildParent;
  key?: ChildKey;
  start: number;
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
  scope: "all" | "statement" = "all",
): void {
  walk(root, visit, order, scope);
}

function walk(
  root: AstNode | readonly AstNode[] | undefined,
  visit: (node: AstNode, parent?: ChildParent, key?: ChildKey) => void,
  order: "pre" | "post",
  scope: "all" | "lists" | "statement",
): void {
  const stack: WalkFrame[] = [];
  // Each frame owns a suffix of the buffers until it finishes. Store slots
  // so a callback can replace a pending child without extending the walk.
  const parents: ChildParent[] = [];
  const keys: ChildKey[] = [];
  const enter = (
    node: AstNode,
    parent?: ChildParent,
    key?: ChildKey,
  ): void => {
    // Statement passes never need expression operands. Keep the same slot
    // scheduling for mutable lists and the same pre/post ordering as walkAst.
    if (scope === "statement" && node instanceof BlockNode) return;
    if (scope === "lists") {
      switch (node.kind) {
        case AstKind.Program:
        case AstKind.Function:
        case AstKind.Block:
        case AstKind.If:
        case AstKind.Loop:
        case AstKind.Switch:
        case AstKind.SwitchCase:
        case AstKind.Try:
          break;
        default:
          return;
      }
    }
    if (order === "pre") visit(node, parent, key);
    if (!CHILD_KEYS[node.kind]) {
      if (order === "post") visit(node, parent, key);
      return;
    }
    const start = keys.length;
    appendChildSlots(node, parents, keys);
    if (keys.length > start) {
      stack.push({ node, parent, key, start, next: start });
    } else if (order === "post") visit(node, parent, key);
  };
  for (const node of Array.isArray(root) ? root : root ? [root] : []) {
    enter(node);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.next < keys.length) {
        const index = top.next++;
        const childParent = parents[index];
        const childKey = keys[index];
        enter(childParent[childKey], childParent, childKey);
        continue;
      }
      stack.pop();
      parents.length = keys.length = top.start;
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
  walk(
    root,
    (node) => {
      if (node instanceof BlockNode) visit(node.statements);
    },
    order,
    "lists",
  );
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
  const children: AstNode[] = [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (predicate(node)) return true;
    appendChildren(node, children);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    children.length = 0;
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
    node.kind === AstKind.Tuple || node.kind === AstKind.Composite ||
    node.kind === AstKind.AbiProjection;
}

/** Post-order expression rewrite over structural fields only. */
export function rewriteExpressions(
  root: AstNode,
  rewrite: (
    expression: ExprNode,
    parent?: Record<string | number, any>,
    key?: string | number,
  ) => ExprNode,
  scope: "all" | "statement" = "all",
): AstNode {
  let result = root;
  walk(
    root,
    (node, parent, key) => {
      const next = isExpressionNode(node) ? rewrite(node, parent, key) : node;
      if (parent) parent[key!] = next;
      else result = next;
    },
    "post",
    scope,
  );
  return result;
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
  pureCall = (call: CallExpr) =>
    call.callKind === "pure-intrinsic" || !!call.functionSummary?.effects,
  observeLoads = false,
): boolean {
  return someAst(
    root,
    (node) =>
      node instanceof CallExpr && !pureCall(node) ||
      node instanceof MemExpr && (observeLoads || !!node.hardwareRegister),
  );
}

/** Address expression stored through by a dereference-shaped assignment. */
export function storeAddressExpression(target: ExprNode): ExprNode | undefined {
  if (target instanceof MemExpr) return target.expr;
  return target instanceof UnaryExpr && String(target.op) === "*"
    ? target.operand
    : undefined;
}

/** Local names needed by declaration, alias and mutability policies.
 * Initializers establish storage. Only subsequent writes require mutability. */
export function localFacts(body: AstNode) {
  const declarations = new Map<string, VariableDeclNode>();
  const referenced = new Set<string>(),
    assigned = new Set<string>(),
    addressTaken = new Set<string>();
  const assign = (target: AstNode) => {
    if (target instanceof VarRefExpr) assigned.add(target.name);
  };
  walkAst(body, (node, _parent, key) => {
    if (node instanceof VariableDeclNode) declarations.set(node.name, node);
    if (node instanceof VarRefExpr) referenced.add(node.name);
    if (node instanceof AssignmentNode) assign(node.target);
    if (node instanceof TupleAssignmentNode) node.targets.forEach(assign);
    if (key === "iterationVariable") assign(node);
    if (
      node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf &&
      node.operand instanceof VarRefExpr
    ) addressTaken.add(node.operand.name);
  });
  return { declarations, referenced, assigned, addressTaken };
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
      tupleTargets.add((node as TupleAssignmentNode).targets);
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
  visitCall?: (call: CallExpr) => void,
): Set<string> {
  const names = new Set<string>();
  let tupleTargets: Set<object> | undefined;
  const parents: ChildParent[] = [];
  const keys: ChildKey[] = [];
  // Each pair holds the start and next slot of a pending parent's children.
  // Read collection is pre-order, so no frame needs to retain its parent node.
  const cursors: number[] = [];
  const scan = (collectTargets: boolean): void => {
    for (const first of Array.isArray(root) ? root : root ? [root] : []) {
      let node: AstNode = first;
      let parent: ChildParent | undefined;
      let key: ChildKey | undefined;
      while (true) {
        if (node.kind === AstKind.VarRef) {
          if (
            !(key === "target" && parent?.kind === AstKind.Assignment) &&
            !tupleTargets?.has(parent as object)
          ) names.add((node as VarRefExpr).name);
        } else if (collectTargets) {
          if (node.kind === AstKind.TupleAssignment) {
            (tupleTargets ??= new Set()).add(
              (node as TupleAssignmentNode).targets,
            );
          } else if (visitCall && node.kind === AstKind.Call) {
            visitCall(node as CallExpr);
          }
        }
        if (CHILD_KEYS[node.kind]) {
          const start = keys.length;
          appendChildSlots(node, parents, keys);
          if (keys.length > start) cursors.push(start, start);
        }
        while (
          cursors.length > 0 &&
          cursors[cursors.length - 1] === keys.length
        ) {
          cursors.pop();
          parents.length = keys.length = cursors.pop()!;
        }
        if (cursors.length === 0) break;
        const next = cursors[cursors.length - 1]++;
        parent = parents[next];
        key = keys[next];
        node = parent[key];
      }
    }
  };
  scan(true);
  if (tupleTargets) {
    // A target array can be shared elsewhere in the tree. Resolve reads
    // against the complete set of target arrays, in encounter order.
    names.clear();
    scan(false);
  }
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
      tupleTargets.add((node as TupleAssignmentNode).targets);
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
