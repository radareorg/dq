import type { ArchModel } from "../arch/ArchUtils.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  AstVisitor,
  BlockNode,
  CallExpr,
  CompositeExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  SwitchCase,
  SwitchNode,
  TryNode,
  TupleAssignmentNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "./HighLevelAST.ts";

/** Only visit sites where a replacement would bind to the intended construct. */
export function gotoSites(stmts: AstNode[], binding?: "break" | "continue") {
  const sites: { list: AstNode[]; idx: number; jump: GotoNode }[] = [];
  const visit = (list: AstNode[]) => {
    for (const [idx, node] of list.entries()) {
      if (node instanceof GotoNode) sites.push({ list, idx, jump: node });
      else if (
        !(binding && node instanceof LoopNode ||
          binding === "break" && node instanceof SwitchNode)
      ) {
        for (const child of childStatementLists(node)) visit(child);
      }
    }
  };
  visit(stmts);
  return sites;
}

/** Include indirect destinations, optionally ignoring one edge being moved. */
export function forEachBranchTarget(
  stmts: AstNode[],
  visit: (target: number) => void,
  except?: GotoNode,
) {
  walkAst(stmts, (n) => {
    if (n === except) except = undefined;
    else if (n instanceof GotoNode) visit(n.target);
    if (n instanceof CallExpr && n.branchTargets) {
      for (const target of n.branchTargets) visit(target);
    }
  });
}

export function collectBranchTargets(
  stmts: AstNode[],
  except?: GotoNode,
): Set<number> {
  const targets = new Set<number>();
  forEachBranchTarget(stmts, (target) => targets.add(target), except);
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
      // Straight-line work may fall through to a returning case. Do not
      // assume that a branch, a break or an enum pattern falls through.
      const fallsThrough = !exhaustive && !cases[i].swiftPattern &&
        !cases[i].whereCondition && body.every((stmt) =>
          stmt instanceof AssignmentNode || stmt instanceof VariableDeclNode ||
          stmt instanceof ExprStmtNode
        );
      const terminates: boolean = statementTerminates(body.at(-1)) ||
        nextTerminates && (!body.length || fallsThrough);
      if (!terminates) {
        return false;
      }
      nextTerminates = terminates;
    }
    return cases.length > 0;
  }
  if (
    node instanceof LoopNode && node.loopType === LoopType.While &&
    node.condition instanceof ConstExpr && node.condition.value === 1
  ) {
    return !someAst(
      node.body,
      (n) => n.kind === AstKind.Break || n.kind === AstKind.Goto,
    );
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

/** Removing a jump to fallthrough must still evaluate an effectful test. */
export function dropRedundantGuard(list: AstNode[], index: number): void {
  const guard = list[index] as IfNode;
  if (containsObservableEffect(guard.condition, undefined, true)) {
    list[index] = new ExprStmtNode(guard.addrRange, guard.condition);
  } else list.splice(index, 1);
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

type ChildParent =
  | AstNode
  | AstNode[]
  | TryNode["catchClauses"][number]
  | CompositeExpr["fields"][number];
type ChildKey = string | number;
type ChildVisitor = (
  child: AstNode,
  parent: ChildParent,
  key: ChildKey,
) => void;

function forEachChild(node: AstNode, visit: ChildVisitor): void {
  for (const key of CHILD_KEYS[node.kind] ?? NO_CHILD_KEYS) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (let i = 0, length = value.length; i < length; i++) {
        if (value[i] instanceof AstNode) visit(value[i], value, i);
      }
    } else if (value instanceof AstNode) visit(value, node, key);
  }
  if (node instanceof TryNode) {
    for (const clause of node.catchClauses) {
      if (clause.body) visit(clause.body, clause, "body");
    }
  } else if (node instanceof CompositeExpr) {
    for (const field of node.fields) visit(field.value, field, "value");
  }
}

export function astChildren(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  forEachChild(node, (child) => children.push(child));
  return children;
}

/** Direct mutable statement lists owned by one structural node. */
export function childStatementLists(node: AstNode): AstNode[][] {
  if (node instanceof BlockNode) return [node.statements];
  const lists: AstNode[][] = [];
  forEachChild(node, (child) => {
    if (child instanceof BlockNode) lists.push(child.statements);
    else if (child instanceof SwitchCase) lists.push(child.body.statements);
  });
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
    parent?: ChildParent,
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
  const collect: ChildVisitor = (_, parent, key) => {
    parents.push(parent);
    keys.push(key);
  };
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
    forEachChild(node, collect);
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
        const child: unknown = Reflect.get(childParent, childKey);
        if (child instanceof AstNode) enter(child, childParent, childKey);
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
  const collect = (child: AstNode) => children.push(child);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (predicate(node)) return true;
    forEachChild(node, collect);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    children.length = 0;
  }
  return false;
}

/** CPU operations and unmodeled effects constrain motion and state substitution. */
export function containsStateBarrier(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(root, isStateBarrier);
}

export function isStateBarrier(node: AstNode): boolean {
  return node instanceof CallExpr &&
    (node.callKind === "opaque-effect" || node.callKind === "system-effect" ||
      node.machineClobbers === "all");
}

export function isExpressionNode(node: AstNode): node is ExprNode {
  return node.kind >= AstKind.Const && node.kind <= AstKind.EnumConst ||
    node.kind === AstKind.Tuple || node.kind === AstKind.Composite ||
    node.kind === AstKind.AbiProjection || node.kind === AstKind.Nullish;
}

/** Post-order expression rewrite over structural fields only. */
export function rewriteExpressions(
  root: AstNode,
  rewrite: (
    expression: ExprNode,
    parent?: ChildParent,
    key?: string | number,
  ) => ExprNode,
  scope: "all" | "statement" = "all",
): AstNode {
  let result = root;
  walk(
    root,
    (node, parent, key) => {
      const next = isExpressionNode(node) ? rewrite(node, parent, key) : node;
      if (parent) Reflect.set(parent, key!, next);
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

// Bound expansion before typed cleanup can recognize idioms and share
// subexpressions. Repeated in-place updates can double the tree every time.
export const MAX_DUPLICATED_NODES = 64;

export function exceedsInlineBudget(value: AstNode, uses: number): boolean {
  if (uses <= 1) return false;
  let size = 0;
  return someAst(value, () => ++size * (uses - 1) > MAX_DUPLICATED_NODES);
}

export function containsCall(
  root: AstNode | readonly AstNode[] | undefined,
): boolean {
  return someAst(root, (node) => node.kind === AstKind.Call);
}

/** Only the explicit operands of these intrinsics participate in register
 * liveness. An unspecified clobber list still requires a call boundary. */
export function isPureMachineIntrinsic(call: CallExpr): boolean {
  return call.callKind === "pure-intrinsic" &&
    call.machineClobbers?.length === 0;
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
      node instanceof CallExpr && (isStateBarrier(node) || !pureCall(node)) ||
      node instanceof AssignmentNode && !!node.indirectStore ||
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

export function variableNames(
  root: AstNode | readonly AstNode[],
  includeDeclarations = false,
) {
  const names = new Set<string>();
  walkAst(root, (node) => {
    if (
      node instanceof VarRefExpr ||
      includeDeclarations && node instanceof VariableDeclNode
    ) names.add(node.name);
  });
  return names;
}

/** Local names needed by declaration, alias and mutability policies.
 * Initializers establish storage. Only subsequent writes require mutability. */
export function localFacts(body: AstNode | readonly AstNode[]) {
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
    // The address is implicit for array decay and the va_start macro.
    if (node instanceof CallExpr && !node.callee && !node.receiver) {
      const out = node.args[0];
      if (
        out instanceof VarRefExpr && (
          node.func === "va_start" && out.typeInfo?.name === "va_list" ||
          out.typeInfo?.isArray &&
            ["fgets", "snprintf", "vsnprintf"].includes(node.func)
        )
      ) addressTaken.add(out.name);
    }
  });
  return { declarations, referenced, assigned, addressTaken };
}

/** Report reads of uninitialized, non-escaping locals on structured paths.
 * A terminating arm cannot reach the join. Stop tracking at unknown edges. */
export function unassignedLocalReads(
  body: BlockNode,
  arch: ArchModel,
): Set<number> {
  const sites = new Set<number>();
  let escaped: Set<string> | undefined;
  const arrays = new Map<string, number>();
  const visit = (block: BlockNode, pending: Set<string>): Set<string> => {
    // Only combine definite element writes along the same structured path.
    const filled = new Map<string, Set<number>>();
    for (const stmt of block.statements) {
      if (
        block === body && stmt instanceof VariableDeclNode &&
        !stmt.initializer &&
        !arch.isRegister(stmt.name)
      ) {
        escaped ??= localFacts(body).addressTaken;
        if (!escaped.has(stmt.name)) pending.add(stmt.name);
        if (stmt.typeInfo.isArray && stmt.typeInfo.arraySize) {
          arrays.set(stmt.name, stmt.typeInfo.arraySize);
        }
        continue;
      }
      if (!pending.size) continue;
      if (stmt instanceof BlockNode) {
        pending = visit(stmt, pending);
        continue;
      }
      if (
        !(stmt instanceof IfNode) && (childStatementLists(stmt).length ||
          stmt.kind === AstKind.Label || stmt instanceof TupleAssignmentNode ||
          containsStateBarrier(stmt))
      ) {
        pending.clear();
        continue;
      }
      // Indexing a local array for a store takes its address. Indexing
      // through a pointer still reads that pointer. Check the index and
      // RHS before crediting the write, including self-referential stores.
      const target = stmt instanceof AssignmentNode &&
          stmt.target instanceof ArrayAccessExpr &&
          stmt.target.array instanceof VarRefExpr &&
          arrays.has(stmt.target.array.name)
        ? stmt.target
        : undefined;
      const reads = target && stmt instanceof AssignmentNode
        ? [target.index, stmt.value]
        : stmt instanceof IfNode
        ? stmt.condition
        : stmt;
      for (const read of variableReads(reads)) {
        if (pending.has(read.name)) {
          sites.add(read.addrRange[0] || stmt.addrRange[0]);
        }
      }
      if (
        target?.array instanceof VarRefExpr && target.index instanceof ConstExpr
      ) {
        const name = target.array.name,
          index = Number(target.index.value),
          length = arrays.get(name)!;
        if (Number.isInteger(index) && index >= 0 && index < length) {
          const writes = filled.get(name) ?? new Set<number>();
          writes.add(index);
          filled.set(name, writes);
          if (writes.size === length) pending.delete(name);
        }
      }
      if (stmt instanceof IfNode) {
        const yes = visit(stmt.thenBlock, new Set(pending));
        if (stmt.elseBlock) pending = visit(stmt.elseBlock, pending);
        for (const name of yes) pending.add(name);
      } else {
        const write = variableWrite(stmt);
        if (write?.value) pending.delete(write.name);
      }
      if (statementTerminates(stmt)) return new Set();
    }
    return pending;
  };
  visit(body, new Set());
  return sites;
}

export interface VariableWrite {
  name: string;
  value?: AstNode;
}

/** Plain local/register write represented by an assignment or declaration. */
export function variableWrite(node: AstNode): VariableWrite | undefined {
  if (
    node instanceof AssignmentNode && !node.indirectStore &&
    node.target instanceof VarRefExpr
  ) {
    return { name: node.target.name, value: node.value };
  }
  return node instanceof VariableDeclNode
    ? { name: node.name, value: node.initializer }
    : undefined;
}

function collectReads(
  root: AstNode | readonly AstNode[] | undefined,
  add: (node: VarRefExpr) => void,
  reset: () => void,
  visitCall?: (call: CallExpr) => void,
  scope: "all" | "statement" = "all",
  observe?: (node: AstNode) => void,
): void {
  let tupleTargets: Set<object> | undefined;
  const read = (node: AstNode, parent?: ChildParent, key?: ChildKey) => {
    if (
      node instanceof VarRefExpr &&
      !(parent instanceof AssignmentNode && key === "target" &&
        !parent.indirectStore) &&
      !(parent && tupleTargets?.has(parent))
    ) add(node);
  };
  walkAst(
    root,
    (node, parent, key) => {
      observe?.(node);
      if (node instanceof TupleAssignmentNode) {
        (tupleTargets ??= new Set()).add(node.targets);
      } else if (node instanceof CallExpr) visitCall?.(node);
      else read(node, parent, key);
    },
    "pre",
    scope,
  );
  if (tupleTargets) {
    // A shared array can appear before the tuple that identifies it as targets.
    reset();
    walkAst(root, read, "pre", scope);
  }
}

export function variableReads(
  root: AstNode | readonly AstNode[] | undefined,
  name?: string,
): VarRefExpr[] {
  const reads: VarRefExpr[] = [];
  collectReads(root, (node) => {
    if (!name || node.name === name) reads.push(node);
  }, () => {
    reads.length = 0;
  });
  return reads;
}

export function variableReadNames(
  root: AstNode | readonly AstNode[] | undefined,
  visitCall?: (call: CallExpr) => void,
): Set<string> {
  const names = new Set<string>();
  collectReads(
    root,
    (node) => names.add(node.name),
    () => names.clear(),
    visitCall,
  );
  return names;
}

/** Preserve multiplicity for dead assignment removal. Legacy indirect
 * calls can still name their input register in the callee text. */
export function machineReads(
  root: AstNode | readonly AstNode[] | undefined,
  arch: ArchModel,
  scope: "all" | "statement" = "all",
  observe?: (node: AstNode) => void,
): string[] {
  const reads: string[] = [];
  let implicit: string[] | undefined;
  const visitCall = (call: CallExpr) => {
    if (call.callKind === "opaque-effect" || call.machineClobbers === "all") {
      for (const name of arch.getRegisterSizes().keys()) {
        (implicit ??= []).push(name);
      }
    }
    if (call.callee || call.cPlusPlusVirtualCall && call.receiver) return;
    for (const name of call.func.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? []) {
      if (arch.isRegister(name)) (implicit ??= []).push(name);
    }
  };
  collectReads(
    root,
    (node) => reads.push(node.name),
    () => {
      reads.length = 0;
    },
    visitCall,
    scope,
    observe,
  );
  return implicit ? reads.concat(implicit) : reads;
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
        !(parent instanceof AssignmentNode &&
          key === "target") &&
        !(parent && tupleTargets.has(parent))
        ? replacement(expression)
        : expression,
  );
}
