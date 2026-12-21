// src/semantics/Il2CppRuntime.ts
// Fold Unity IL2CPP runtime idioms out of a structured function so the C#
// rendering reads as the managed source did (see Il2Cpp.ts):
//
//   * the lazy metadata guard every method using literals or types opens
//     with, `if ((flag & 1) == 0) { init(&slot)...; flag = 1; [page+off] =
//     flag; }`, including spills a call around it saves and restores, plus
//     the flag load and page address left without readers;
//   * string-literal slot loads `*(&_stringLiteral<SHA1>)`, directly or via
//     a register holding the slot address, become the literal's value when
//     the metadata token resolves, else a readable slot name.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  forEachStatementList,
  localFacts,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  variableReads,
  variableWrite,
} from "../ast/AstTraversal.ts";
import {
  il2cppStringLiteralSlotHash,
  isIl2CppMetadataInitializer,
} from "./Il2Cpp.ts";

export type Il2CppLiteralResolver = (slot: number) => string | undefined;

function unwrap(node: AstNode | undefined): AstNode | undefined {
  while (node?.kind === AstKind.Cast) node = (node as CastExpr).expr;
  return node;
}

function constValue(
  node: AstNode | undefined,
): number | bigint | string | undefined {
  const value = unwrap(node);
  return value instanceof ConstExpr ? value.value : undefined;
}

function varName(node: AstNode | undefined): string | undefined {
  const value = unwrap(node);
  return value instanceof VarRefExpr ? value.name : undefined;
}

/** `(v & 1) == 0`: the guard variable `v`. */
function guardFlag(condition: AstNode): string | undefined {
  const test = unwrap(condition);
  if (!(test instanceof BinaryExpr) || String(test.op) !== "==") return;
  if (constValue(test.right) !== 0) return;
  const mask = unwrap(test.left);
  if (!(mask instanceof BinaryExpr) || String(mask.op) !== "&") return;
  return constValue(mask.right) === 1 ? varName(mask.left) : undefined;
}

function initializerCall(stmt: AstNode): boolean {
  if (!(stmt instanceof ExprStmtNode)) return false;
  const call = stmt.expr;
  return call instanceof CallExpr && isIl2CppMetadataInitializer(call.func);
}

/** Statements of a guard body that only perform the initialization. */
function isGuardBody(flag: string, statements: AstNode[]): boolean {
  let calls = 0;
  let stores = 0;
  const copies: Array<[string, string]> = [];
  for (const stmt of statements) {
    if (initializerCall(stmt)) {
      calls++;
      continue;
    }
    if (!(stmt instanceof AssignmentNode)) return false;
    if (stmt.target instanceof MemExpr) {
      const value = constValue(stmt.value) ?? varName(stmt.value);
      if (value !== 1 && value !== flag) return false;
      if (someAst(stmt.target, (node) => node.kind === AstKind.Call)) {
        return false;
      }
      stores++;
      continue;
    }
    const target = varName(stmt.target);
    if (!target) return false;
    if (target === flag && constValue(stmt.value) === 1) continue;
    const source = varName(stmt.value);
    if (!source) return false;
    copies.push([target, source]);
  }
  // A spill is only noise when the same body restores it: `t = a; ...;
  // a = t` leaves `a` as it was (t is the call-preserved scratch).
  const restored = copies.every(([target, source]) =>
    copies.some(([back, from]) => back === source && from === target)
  );
  return calls > 0 && stores === 1 && restored;
}

/** Initializer values with no observable effect when dropped. */
function isPureValue(node: AstNode | undefined): boolean {
  return !!node && !containsObservableEffect(node, () => false);
}

/** Delete pure writes of variables that nothing reads anymore. */
function removeUnreadWrites(body: BlockNode, candidates: Set<string>): void {
  for (const name of candidates) {
    if (variableReads(body, name).length > 0) continue;
    const writes: Array<[AstNode[], AstNode]> = [];
    let pure = true;
    forEachStatementList(body, (list) => {
      for (const stmt of list) {
        const write = variableWrite(stmt);
        if (write?.name !== name) continue;
        writes.push([list, stmt]);
        pure &&= isPureValue(write.value);
      }
    });
    if (!pure) continue;
    for (const [list, stmt] of writes) list.splice(list.indexOf(stmt), 1);
  }
}

function foldMetadataGuards(body: BlockNode): void {
  const unread = new Set<string>();
  forEachStatementList(body, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const stmt = list[i];
      if (!(stmt instanceof IfNode) || stmt.elseBlock) continue;
      const flag = guardFlag(stmt.condition);
      if (!flag || !isGuardBody(flag, stmt.thenBlock.statements)) continue;
      for (const read of variableReads(stmt)) unread.add(read.name);
      for (const inner of stmt.thenBlock.statements) {
        const name = variableWrite(inner)?.name;
        if (name) unread.add(name);
      }
      list.splice(i, 1);
      removeDeadFlagLoad(list, i, flag);
    }
  });
  removeUnreadWrites(body, unread);
}

/** Straight-line statements: no labels, jumps or nested control flow. */
function isSimpleStatement(stmt: AstNode): boolean {
  return stmt instanceof AssignmentNode || stmt instanceof ExprStmtNode ||
    stmt.kind === AstKind.VariableDecl;
}

/**
 * A reused flag register keeps other readers, so its load ahead of a folded
 * guard only dies locally: drop it when straight-line code overwrites the
 * register before anything reads it again.
 */
function removeDeadFlagLoad(list: AstNode[], at: number, flag: string): void {
  let load = at - 1;
  while (load >= 0 && variableWrite(list[load])?.name !== flag) {
    if (!isSimpleStatement(list[load])) return;
    if (variableReads(list[load], flag).length > 0) return;
    load--;
  }
  if (load < 0 || !(list[load] instanceof AssignmentNode)) return;
  if (!isPureValue(variableWrite(list[load])!.value)) return;
  for (let next = at; next < list.length; next++) {
    const stmt = list[next];
    if (!isSimpleStatement(stmt)) return;
    if (variableReads(stmt, flag).length > 0) return;
    if (variableWrite(stmt)?.name === flag) {
      list.splice(load, 1);
      return;
    }
  }
}

/** The literal slot an address expression names, if any. */
function slotOf(
  node: AstNode | undefined,
): { hash: string; addr?: number } | undefined {
  let value = unwrap(node);
  if (value instanceof UnaryExpr && String(value.op) === "&") {
    const hash = il2cppStringLiteralSlotHash(varName(value.operand));
    return hash ? { hash, addr: value.address?.absolute } : undefined;
  }
  value = unwrap(value);
  if (value instanceof VarRefExpr) {
    const hash = il2cppStringLiteralSlotHash(value.name);
    return hash ? { hash, addr: value.address?.absolute } : undefined;
  }
  return undefined;
}

function foldStringLiterals(
  body: BlockNode,
  resolve?: Il2CppLiteralResolver,
): void {
  // Registers holding a slot address: their only write is that address.
  const holders = new Map<string, { hash: string; addr?: number }>();
  const writes = new Map<string, number>();
  forEachStatementList(body, (list) => {
    for (const stmt of list) {
      const write = variableWrite(stmt);
      if (write) writes.set(write.name, (writes.get(write.name) ?? 0) + 1);
    }
  });
  forEachStatementList(body, (list) => {
    for (const stmt of list) {
      const write = variableWrite(stmt);
      const slot = write && slotOf(write.value);
      if (slot && writes.get(write.name) === 1) holders.set(write.name, slot);
    }
  });

  const literals = new Set<ExprNode>();
  const literal = (
    load: MemExpr,
    slot: { hash: string; addr?: number },
  ): ExprNode => {
    const value = slot.addr === undefined ? undefined : resolve?.(slot.addr);
    const constant = value === undefined
      ? new VarRefExpr(load.addrRange, `stringLiteral${slot.hash.slice(0, 8)}`)
      : new ConstExpr(load.addrRange, value);
    literals.add(constant);
    return constant;
  };
  rewriteExpressions(body, (expression) => {
    if (!(expression instanceof MemExpr)) return expression;
    const address = unwrap(expression.expr);
    const slot = slotOf(address) ??
      holders.get(varName(address) ?? "");
    return slot ? literal(expression, slot) : expression;
  });
  removeUnreadWrites(body, new Set(holders.keys()));

  // A register written once with a literal is that literal everywhere.
  forEachStatementList(body, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const write = variableWrite(list[i]);
      if (
        !write || writes.get(write.name) !== 1 ||
        !literals.has(write.value as ExprNode)
      ) continue;
      const value = write.value as ExprNode;
      replaceVariableReads(
        body,
        write.name,
        (read) =>
          value instanceof ConstExpr
            ? new ConstExpr(read.addrRange, value.value)
            : new VarRefExpr(read.addrRange, (value as VarRefExpr).name),
      );
      list.splice(i, 1);
    }
  });
}

function mentionsIl2Cpp(body: BlockNode): boolean {
  return someAst(
    body,
    (node) =>
      node instanceof CallExpr && isIl2CppMetadataInitializer(node.func) ||
      node instanceof VarRefExpr && !!il2cppStringLiteralSlotHash(node.name),
  );
}

export function recoverIl2CppRuntime(
  body: BlockNode,
  resolveLiteral?: Il2CppLiteralResolver,
): void {
  if (!mentionsIl2Cpp(body)) return;
  foldMetadataGuards(body);
  foldStringLiterals(body, resolveLiteral);
}

// r2 type names cannot contain dots. Accept an explicit current-binary
// layout only when replacing namespace separators is unambiguous.
export function il2cppReceiver(
  fn: FunctionNode,
  signature: string | undefined,
  layouts: import("../types/StructLayout.ts").StructLayouts,
) {
  const match = /^([a-zA-Z][a-zA-Z0-9.]*)\.[\w]+\(this;/.exec(signature ?? "");
  const param = fn.signature.parameters[0];
  if (!match || !param) return;
  const owner = "il2cpp_" + match[1].replace(/\./g, "_");
  if (!layouts.has(owner)) return;
  const { assigned, declarations, addressTaken } = localFacts(fn.body);
  const names = new Map<string, string>();
  for (const name of [param.name, param.storage]) {
    if (
      typeof name === "string" && !assigned.has(name) &&
      !declarations.has(name) && !addressTaken.has(name)
    ) names.set(name, owner);
  }
  return names;
}
