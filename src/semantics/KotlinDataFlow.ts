import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  astChildren,
  childStatementLists,
  countAst,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  statementLists,
  variableReads,
  variableWrite,
} from "../ast/AstTraversal.ts";
import { isKotlinUpcast, kotlinSourceType } from "./KotlinTypes.ts";

export type RegisterTypeTable = (name: string) => string | undefined;

interface ListParent {
  list: AstNode[];
  index: number;
  node: AstNode;
}

/** Enclosing statement (and its list) of every nested statement list. */
function buildParents(fn: FunctionNode): Map<AstNode[], ListParent> {
  const parents = new Map<AstNode[], ListParent>();
  const visit = (list: AstNode[]): void => {
    list.forEach((stmt, index) => {
      for (const child of childStatementLists(stmt)) {
        parents.set(child, { list, index, node: stmt });
        visit(child);
      }
    });
  };
  visit(fn.body.statements);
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
  const parents = buildParents(fn);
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
    const parent = parents.get(current);
    if (!parent) return true;
    if (parent.node.kind === AstKind.Loop) {
      const loop = parent.node as LoopNode;
      let covered = false;
      for (const part of [loop.iter, loop.condition, loop.body]) {
        const access = firstAccess(part, name);
        if (access === "read") return false;
        if (access === "write") {
          covered = true;
          break;
        }
      }
      if (!covered && loop.loopType !== LoopType.DoWhile) {
        if (firstAccess(loop.condition, name) === "read") return false;
      }
    }
    current = parent.list;
    at = parent.index;
  }
  return false;
}

export function countNameReferences(node: AstNode, name: string): number {
  return countAst(
    node,
    (child) =>
      (child instanceof VarRefExpr && child.name === name) ||
      (child instanceof VariableDeclNode && child.name === name),
  );
}

export function replaceReads(
  node: AstNode,
  name: string,
  value: ExprNode,
): void {
  replaceVariableReads(node, name, () => value);
}

export function varName(node: AstNode | undefined): string | undefined {
  return node instanceof VarRefExpr ? node.name : undefined;
}

export function writesRegister(node: AstNode, name: string): boolean {
  return someAst(node, (child) => {
    const write = variableWrite(child);
    return write?.name === name && !!write.value;
  });
}

export function countWritesOf(node: AstNode, name: string): number {
  return countAst(node, (child) => variableWrite(child)?.name === name);
}

/** A statement without calls, stores through references, or control flow. */
export function isPureStatement(stmt: AstNode): boolean {
  if (stmt instanceof AssignmentNode) {
    return stmt.target instanceof VarRefExpr && isPureValue(stmt.value);
  }
  return stmt instanceof VariableDeclNode && isPureValue(stmt.initializer);
}

/** Reads of a register: VarRef occurrences that are not assignment targets. */
export function countReads(node: AstNode, name: string): number {
  return variableReads(node, name).length;
}

/** True for values without side effects (no calls, loads, or constructions). */
export function isPureValue(node: AstNode | undefined): boolean {
  if (!node) return true;
  if (node instanceof CallExpr) {
    return (
      node.func === "__new_array" || node.arrayLiteral ||
      node.func === "__string_template"
    ) && node.args.every(isPureValue);
  }
  return node.kind !== AstKind.Deref && astChildren(node).every(isPureValue);
}

/**
 * True when nothing with observable state (calls, field or array reads) is
 * evaluated before the read of `name` in `node`.
 */
export function readIsFirstEffect(
  node: AstNode | undefined,
  name: string,
): boolean {
  let found = false;
  let blocked = false;
  const visit = (current: AstNode | undefined): void => {
    if (found || blocked || !current) return;
    switch (current.kind) {
      case AstKind.VarRef:
        if ((current as VarRefExpr).name === name) found = true;
        return;
      case AstKind.Const:
        return;
      case AstKind.Call:
        for (const arg of (current as CallExpr).args) visit(arg);
        if (!found) blocked = true;
        return;
      case AstKind.MemberAccess:
        if ((current as MemberAccessExpr).staticField) {
          blocked = true;
          return;
        }
        visit((current as MemberAccessExpr).object);
        if (!found) blocked = true;
        return;
      case AstKind.ArrayAccess:
        visit((current as ArrayAccessExpr).array);
        visit((current as ArrayAccessExpr).index);
        if (!found) blocked = true;
        return;
      case AstKind.Binary:
        visit((current as BinaryExpr).left);
        visit((current as BinaryExpr).right);
        return;
      case AstKind.Unary:
        visit((current as UnaryExpr).operand);
        return;
      case AstKind.Cast:
        visit((current as CastExpr).expr);
        return;
      case AstKind.Conditional:
        visit((current as ConditionalExpr).condition);
        if (!found) blocked = true;
        return;
      default:
        blocked = true;
    }
  };
  visit(node);
  return found && !blocked;
}

/** Substitute a dominating integer or string literal through its live region. */
export function substituteRegionConstants(
  fn: FunctionNode,
  protectedNames: Set<string>,
): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const write = variableWrite(list[index]);
      if (!write?.value || protectedNames.has(write.name)) continue;
      const { name, value } = write;
      if (
        value.kind !== AstKind.Const ||
        (value as ConstExpr).literalKind === "class"
      ) continue;
      const literal = (value as ConstExpr).value;
      if (
        typeof literal !== "string" &&
        !(typeof literal === "number" && Number.isInteger(literal))
      ) continue;
      let end = index + 1;
      while (end < list.length && !writesRegister(list[end], name)) end++;
      for (const target of list.slice(index + 1, end)) {
        replaceReads(target, name, value as ExprNode);
      }
      const next = list[end];
      if (
        next instanceof AssignmentNode && varName(next.target) === name
      ) {
        replaceReads(next.value, name, value as ExprNode);
        if (varName(next.value) === name) next.value = value as ExprNode;
      }
      if (deadAfter(fn, list, index, name)) {
        list.splice(index, 1);
        index--;
      }
    }
  }
}

/** Inline a temporary into its sole safe consumer. */
export function inlineSingleUseTemporaries(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index + 1 < list.length; index++) {
      const write = variableWrite(list[index]);
      if (!write?.value) continue;
      const { name, value } = write as { name: string; value: ExprNode };
      let consumerIndex = index + 1;
      if (isPureValue(value)) {
        while (
          consumerIndex < list.length &&
          countNameReferences(list[consumerIndex], name) === 0 &&
          isPureStatement(list[consumerIndex])
        ) consumerIndex++;
      }
      const next = list[consumerIndex];
      if (!next) continue;
      const consumerExpr = next instanceof ReturnNode ||
          next instanceof ThrowNode
        ? next.expr
        : next instanceof AssignmentNode
        ? next.value
        : next instanceof ExprStmtNode
        ? next.expr
        : next instanceof IfNode
        ? next.condition
        : next instanceof SwitchNode
        ? next.expr
        : undefined;
      if (!consumerExpr || countReads(consumerExpr, name) !== 1) continue;
      if (next instanceof IfNode) {
        const arms = [next.thenBlock, next.elseBlock].filter(
          Boolean,
        ) as BlockNode[];
        if (!arms.every((arm) => writtenBeforeRead(arm.statements, name))) {
          continue;
        }
      } else if (next instanceof SwitchNode) {
        if (
          !next.cases.every((c) => writtenBeforeRead(c.body.statements, name))
        ) {
          continue;
        }
      } else if (countReads(next, name) !== 1) continue;
      const consumerRewrites = next instanceof AssignmentNode &&
        varName(next.target) === name;
      const consumerExits = next instanceof ReturnNode ||
        next instanceof ThrowNode;
      if (
        !consumerRewrites && !consumerExits &&
        !deadAfter(fn, list, consumerIndex, name)
      ) continue;
      if (
        next instanceof AssignmentNode &&
        !(next.target instanceof VarRefExpr) &&
        countReads(next.target, name) > 0
      ) continue;
      if (!isPureValue(value) && !readIsFirstEffect(consumerExpr, name)) {
        continue;
      }
      if (varName(consumerExpr) === name) {
        if (next instanceof ReturnNode || next instanceof ThrowNode) {
          next.expr = value;
        } else if (next instanceof AssignmentNode) next.value = value;
        else if (next instanceof ExprStmtNode) next.expr = value;
        else if (next instanceof IfNode) next.condition = value;
        else if (next instanceof SwitchNode) next.expr = value;
      } else replaceReads(consumerExpr, name, value);
      list.splice(index, 1);
      index--;
    }
  }
}

/** Replace an alias register with its stable source throughout its live region. */
export function foldCopies(
  fn: FunctionNode,
  protectedNames: Set<string>,
  typeOf: RegisterTypeTable,
): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (!(stmt instanceof AssignmentNode)) continue;
      const name = varName(stmt.target);
      let copied = stmt.value as ExprNode;
      if (copied instanceof CastExpr) {
        const inner = varName(copied.expr);
        const innerType = inner ? typeOf(inner) : undefined;
        if (
          inner && innerType &&
          isKotlinUpcast(
            kotlinSourceType(copied.toType?.name),
            kotlinSourceType(innerType),
          )
        ) {
          copied = copied.expr as ExprNode;
          stmt.value = copied;
        }
      }
      const source = varName(copied);
      if (
        !name || !source || name === source || protectedNames.has(name) ||
        copied instanceof VarRefExpr && copied.isThis
      ) continue;
      const stable = countWritesOf(fn.body, source) ===
        (protectedNames.has(source) ? 0 : 1);
      if (!stable) continue;
      let end = index + 1;
      while (end < list.length && !writesRegister(list[end], name)) end++;
      for (const target of list.slice(index + 1, end)) {
        replaceReads(target, name, stmt.value as ExprNode);
      }
      const following = list[end];
      if (
        following instanceof AssignmentNode &&
        varName(following.target) === name
      ) replaceReads(following.value, name, stmt.value as ExprNode);
      if (deadAfter(fn, list, index, name)) {
        list.splice(index, 1);
        index--;
      }
    }
  }
}

/** Drop `x = x as Supertype` when the source type proves it is an upcast. */
export function dropSelfUpcasts(
  fn: FunctionNode,
  typeOf: RegisterTypeTable,
): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (!(stmt instanceof AssignmentNode)) continue;
      const name = varName(stmt.target);
      if (!name || !(stmt.value instanceof CastExpr)) continue;
      const sourceType = typeOf(name);
      if (
        varName(stmt.value.expr) !== name || !sourceType ||
        !isKotlinUpcast(
          kotlinSourceType(stmt.value.toType?.name),
          kotlinSourceType(sourceType),
        )
      ) continue;
      list.splice(index, 1);
      index--;
    }
  }
}

/** Reuse the local introduced for repeated spellings of the same cast. */
export function reuseCastLocals(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (!(stmt instanceof AssignmentNode)) continue;
      const name = varName(stmt.target);
      if (!name || !(stmt.value instanceof CastExpr)) continue;
      const source = varName(stmt.value.expr);
      const type = stmt.value.toType?.name;
      if (!source || !type) continue;
      for (let at = index + 1; at < list.length; at++) {
        const target = list[at];
        if (writesRegister(target, name) || writesRegister(target, source)) {
          break;
        }
        rewriteExpressions(target, (expr) => {
          if (!(expr instanceof CastExpr)) return expr;
          return expr.toType?.name === type && varName(expr.expr) === source &&
              !expr.safeCast
            ? new VarRefExpr(expr.addrRange, name, expr.typeInfo)
            : expr;
        });
      }
    }
  }
}

/** Coalesce a move immediately overwritten by an equivalent check-cast. */
export function dropRedundantCopies(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index + 1 < list.length; index++) {
      const first = list[index];
      const second = list[index + 1];
      if (
        !(first instanceof AssignmentNode) ||
        !(second instanceof AssignmentNode)
      ) continue;
      const target = varName(first.target);
      const source = varName(first.value);
      if (!target || !source || varName(second.target) !== target) continue;
      if (!(second.value instanceof CastExpr)) continue;
      const inner = varName(second.value.expr);
      if (inner !== source && inner !== target) continue;
      if (inner === target) second.value.expr = first.value;
      list.splice(index, 1);
      index--;
    }
  }
}

/** Drop a pure write whose incoming value is dead on every following path. */
export function dropDeadWrites(
  fn: FunctionNode,
  protectedNames: Set<string>,
): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const write = variableWrite(list[index]);
      if (
        !write?.value || protectedNames.has(write.name) ||
        !isPureValue(write.value) ||
        !deadAfter(fn, list, index, write.name)
      ) continue;
      list.splice(index, 1);
      index--;
    }
  }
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
function firstAccess(node: any, name: string): Access {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const access = firstAccess(item, name);
      if (access) return access;
    }
    return undefined;
  }
  switch (node.kind) {
    case AstKind.VarRef:
      return node.name === name ? "read" : undefined;
    case AstKind.Assignment: {
      const value = firstAccess(node.value, name);
      return value ||
        (varName(node.target) === name
          ? "write"
          : firstAccess(node.target, name));
    }
    case AstKind.VariableDecl: {
      const init = firstAccess(node.initializer, name);
      return init ||
        (node.name === name && node.initializer ? "write" : undefined);
    }
    case AstKind.If: {
      const condition = firstAccess(node.condition, name);
      if (condition) return condition;
      const arms = [node.thenBlock, node.elseBlock].filter(Boolean)
        .map((arm) => firstAccess(arm, name));
      if (arms.includes("read")) return "read";
      return arms.length === 2 && arms.every((arm) => arm === "write")
        ? "write"
        : undefined;
    }
    case AstKind.Loop:
      for (const part of [node.init, node.condition, node.body, node.iter]) {
        if (firstAccess(part, name) === "read") return "read";
      }
      return undefined;
    case AstKind.Switch: {
      const subject = firstAccess(node.expr, name);
      if (subject) return subject;
      return node.cases.some((c: any) => firstAccess(c.body, name) === "read")
        ? "read"
        : undefined;
    }
    case AstKind.Try:
      return [node.tryBlock, node.catchBlock, node.finallyBlock].some((part) =>
          firstAccess(part, name) === "read"
        )
        ? "read"
        : undefined;
    default:
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        if (value && typeof value === "object") {
          const access = firstAccess(value, name);
          if (access) return access;
        }
      }
      return undefined;
  }
}
