import {
  AssignmentNode,
  AstKind,
  AstNode,
  FunctionNode,
  IfNode,
  LoopNode,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  astChildren,
  childStatementLists,
  forEachStatementList,
} from "../ast/AstTraversal.ts";

interface ListParent {
  list: AstNode[];
  index: number;
  node: AstNode;
}

/** Enclosing statement (and its list) of every nested statement list. */
function buildParents(fn: FunctionNode): Map<AstNode[], ListParent> {
  const parents = new Map<AstNode[], ListParent>();
  forEachStatementList(fn, (list) => {
    list.forEach((stmt, index) => {
      for (const child of childStatementLists(stmt)) {
        parents.set(child, { list, index, node: stmt });
      }
    });
  });
  return parents;
}

/**
 * True when the value `name` holds after `list[index]` is never read: every
 * path from there writes it first, or ends the function.
 */
export function deadAfter(
  fn: FunctionNode,
  list: AstNode[],
  index: number,
  name: string,
): boolean {
  let parents: ReturnType<typeof buildParents> | undefined;
  let current = list;
  let at = index;
  for (let depth = 0; depth < 64; depth++) {
    for (let i = at + 1; i < current.length; i++) {
      const stmt = current[i];
      const access = firstAccess(stmt, name);
      if (access === "read") return false;
      if (access === "write") return true;
      if (stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw) {
        return true;
      }
      if (stmt.kind === AstKind.Continue || stmt.kind === AstKind.Break) break;
    }
    if (current === fn.body.statements) return true;
    const parent = (parents ??= buildParents(fn)).get(current);
    if (!parent || parent.node.kind === AstKind.Try) return false;
    if (parent.node.kind === AstKind.Loop) {
      const loop = parent.node as LoopNode;
      for (const part of [loop.iter, loop.condition, loop.body]) {
        const access = firstAccess(part, name);
        if (access === "read") return false;
        if (access === "write") break;
      }
    }
    current = parent.list;
    at = parent.index;
  }
  return false;
}

/** True when every path writes `name` before reading its incoming value. */
export function writtenBeforeRead(
  statements: AstNode[],
  name: string,
): boolean {
  for (const stmt of statements) {
    const access = firstAccess(stmt, name);
    if (access === "read") return false;
    if (access === "write") return true;
    if (stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw) {
      return true;
    }
  }
  return true;
}

type Access = "read" | "write" | undefined;

/** First access to `name` in evaluation order of one statement tree. */
function firstAccess(node: AstNode | undefined, name: string): Access {
  if (!node) return undefined;
  if (node instanceof VarRefExpr) {
    return node.name === name ? "read" : undefined;
  }
  if (node instanceof AssignmentNode) {
    return firstAccess(node.value, name) ??
      (node.target instanceof VarRefExpr && node.target.name === name
        ? "write"
        : firstAccess(node.target, name));
  }
  if (node instanceof VariableDeclNode) {
    return firstAccess(node.initializer, name) ??
      (node.name === name && node.initializer ? "write" : undefined);
  }
  if (node instanceof IfNode) {
    const condition = firstAccess(node.condition, name);
    if (condition) return condition;
    const yes = firstAccess(node.thenBlock, name);
    const no = firstAccess(node.elseBlock, name);
    if (yes === "read" || no === "read") return "read";
    return yes === "write" && no === "write" ? "write" : undefined;
  }
  // A write in one arm, handler or loop body cannot kill the incoming
  // value for the others. Include clause-specific handlers and case guards.
  if (node instanceof SwitchNode) {
    const subject = firstAccess(node.expr, name);
    if (subject) return subject;
    return node.cases.some((branch) => firstAccess(branch, name) === "read")
      ? "read"
      : undefined;
  }
  const conditional = node.kind === AstKind.Loop || node.kind === AstKind.Try;
  for (const child of astChildren(node)) {
    const access = firstAccess(child, name);
    if (access === "read" || (access === "write" && !conditional)) {
      return access;
    }
  }
  return undefined;
}
