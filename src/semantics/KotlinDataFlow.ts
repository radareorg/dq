import { deadAfter, writtenBeforeRead } from "./JvmLiveness.ts";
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
  MemberAccessExpr,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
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
  return !containsObservableEffect(
    node,
    (call) =>
      call.func === "__new_array" || call.arrayLiteral === true ||
      call.func === "__string_template",
    true,
  );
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
        // A pure RHS may still depend on locals. Moving its read across
        // their assignment changes the value captured by the temporary.
        const inputs = new Set(variableReads(value).map((read) => read.name));
        while (
          consumerIndex < list.length &&
          countNameReferences(list[consumerIndex], name) === 0 &&
          isPureStatement(list[consumerIndex])
        ) {
          const target = variableWrite(list[consumerIndex]);
          if (!target || inputs.has(target.name)) break;
          consumerIndex++;
        }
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
