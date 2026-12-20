import { swiftRuntimeCallInfo } from "./SwiftRuntime.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { registerDefinitionBefore } from "../analysis/RegisterInputs.ts";
import {
  AssignmentNode,
  AstKind,
  type AstNode,
  CallExpr,
  ConstExpr,
  type ExprNode,
  ExprStmtNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  ReturnNode,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { foldSwiftStringEquality, type SwiftStringWord } from "./SwiftABI.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";
import {
  childStatementLists,
  containsObservableEffect,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRInstruction,
  type IRMemoryRef,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { storageBitWidth } from "../ir/Storage.ts";

/** Structuring consumes the field copy and Bool store before a SwiftUI
 * setter. Recover the stored byte at its own program point. */
export function resolveSwiftStateSetters(
  body: AstNode[],
  insts: readonly IRInstruction[],
  arch: ArchModel,
  selfField: (ref: IRMemoryRef, at: IRInstruction) => string | undefined,
): void {
  function assignment(call: CallExpr) {
    const addr = call.addrRange[0];
    const end = insts.findIndex((inst) => inst.addr === addr);
    let value: number | undefined, field: string | undefined;
    for (let i = end - 1; i >= 0; i--) {
      const inst = insts[i];
      if (
        inst.isCall() &&
        swiftRuntimeCallInfo(inst.callTarget ?? "")?.name ===
          "swift_instantiateConcreteTypeFromMangledName"
      ) continue;
      if (
        inst.isCall() || inst.isJump() || inst.isReturn() ||
        instructionHasStateBarrier(inst)
      ) break;
      for (const effect of instructionExprs(inst).slice().reverse()) {
        if (!(effect instanceof AssignExpression)) continue;
        if (
          !field && effect.dst instanceof RegisterExpression &&
          effect.src instanceof MemoryExpression
        ) {
          field = selfField(effect.src.memref, inst);
        }
        if (
          value === undefined && effect.dst instanceof MemoryExpression &&
          storageBitWidth(effect.dst.memref) === 8
        ) {
          const src = effect.src;
          const reg = src instanceof RegisterExpression
            ? src.register.name
            : undefined;
          const input = reg
            ? registerDefinitionBefore(insts, i, reg, arch, { preserved: true })
              ?.src
            : src;
          value = arch.isZeroRegister(reg)
            ? 0
            : input instanceof ConstantExpression
            ? Number(input.constant.value)
            : undefined;
          if (value !== 0 && value !== 1) return;
        }
      }
      if (field && value !== undefined) {
        const range = call.addrRange;
        return new AssignmentNode(
          range,
          new MemberAccessExpr(
            range,
            new VarRefExpr(range, "self"),
            field.replace(/^_/, ""),
          ),
          new ConstExpr(range, value, TypeInfo.boolean()),
        );
      }
    }
  }
  function visit(list: AstNode[]) {
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      const expr = stmt instanceof ExprStmtNode || stmt instanceof ReturnNode
        ? stmt.expr
        : undefined;
      if (
        expr instanceof CallExpr && !expr.callee &&
        /wrappedValue(?:.*s_?|\.setter)$/.test(expr.func)
      ) {
        const write = assignment(expr);
        if (!write) continue;
        list[i] = write;
        if (stmt instanceof ReturnNode) {
          list.splice(++i, 0, new ReturnNode(stmt.addrRange));
        }
      } else for (const child of childStatementLists(stmt)) visit(child);
    }
  }
  visit(body);
}

/**
 * How a Swift callee hands back an indirect (memory) result: the caller
 * passes the result slot's address in `register` and reads the words back
 * from the slot and, for a two-word String, the slot one word above it.
 */
export interface SwiftIndirectResult {
  register: string;
  /** The named stack slot one word above `slot`, when r2 has one. */
  nextWord: (slot: string) => string | undefined;
}

/**
 * Connect Swift property-wrapper accessors to the field they act on. At
 * -O the SwiftUI `@State` getter/setter is inlined as: copy `self._field`
 * into a temp, then call `State.wrappedValue.getter/setter` on it. reflow
 * recovers the field copy as `self._field` but leaves the call opaque
 * (`SwiftUI.State.wrappedValue.getter()`). Rewrite a getter call to the
 * field access it reads (`self._password`) — the projected value, so the
 * backing `_` is dropped. The nearest preceding, unconsumed `self._field`
 * source in the same statement list feeds the call; ambiguity (two sources,
 * or a wrapper-selecting csel) leaves the call untouched.
 */
export function resolveSwiftPropertyAccessors(
  stmts: AstNode[],
  indirect?: SwiftIndirectResult,
): void {
  const isGetter = (n: AstNode): boolean =>
    n instanceof CallExpr &&
    /wrappedValue(?:.*g_?|\.getter)$/.test(n.func);
  // A getter whose value is not consumed in place returned it through
  // memory (a generic wrappedValue getter): see connectIndirectGetter.
  const isBareGetter = (stmt: AstNode): boolean =>
    stmt.kind === AstKind.ExprStmt && isGetter((stmt as ExprStmtNode).expr);
  // A `<target> = self._field` source: its value is a bare self member.
  const fieldSourceOf = (stmt: AstNode): MemberAccessExpr | undefined => {
    const value = stmt.kind === AstKind.Assignment
      ? (stmt as AssignmentNode).value
      : stmt.kind === AstKind.VariableDecl
      ? (stmt as VariableDeclNode).initializer
      : undefined;
    if (
      value instanceof MemberAccessExpr &&
      value.object instanceof VarRefExpr && value.object.name === "self"
    ) {
      return value;
    }
    return undefined;
  };
  const projected = (field: MemberAccessExpr): MemberAccessExpr =>
    new MemberAccessExpr(
      field.addrRange,
      new VarRefExpr(field.addrRange, "self"),
      field.member.replace(/^_/, ""),
      field.typeInfo,
    );
  // A field copy is evidence for one getter in the same list. Never
  // connect it to either arm of a nested branch or duplicate it.
  function substitute(stmt: AstNode, source: MemberAccessExpr) {
    const root = stmt instanceof IfNode || stmt instanceof LoopNode
      ? stmt.condition
      : stmt instanceof SwitchNode
      ? stmt.expr
      : childStatementLists(stmt).length
      ? undefined
      : stmt;
    if (!root) return false;
    let count = 0;
    walkAst(root, (node) => {
      if (isGetter(node)) count++;
    });
    if (count !== 1) return count > 0;
    const rewritten = rewriteExpressions(
      root,
      (node) => isGetter(node) ? projected(source) : node,
    );
    if (stmt instanceof IfNode || stmt instanceof LoopNode) {
      stmt.condition = rewritten;
    } else if (stmt instanceof SwitchNode) stmt.expr = rewritten;
    return true;
  }

  const walk = (list: AstNode[]) => {
    let pending: MemberAccessExpr | undefined;
    let ambiguous = false;
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      // Substitute using the field source seen earlier in THIS list, before
      // recording this statement's own source.
      if (pending && !ambiguous) {
        if (indirect && isBareGetter(stmt)) {
          const source = pending;
          const removed = connectIndirectGetter(
            list,
            i,
            () => projected(source),
            indirect,
          );
          if (removed > 0) {
            pending = undefined;
            i -= removed; // the next statement moved up to i - removed + 1
            continue;
          }
        }
        if (substitute(stmt, pending)) pending = undefined;
      }
      const children = childStatementLists(stmt);
      if (children.length) pending = undefined;
      for (const child of children) walk(child);
      const src = fieldSourceOf(stmt);
      if (src) {
        ambiguous = pending !== undefined; // a second unconsumed source
        pending = src;
      }
    }
  };
  walk(stmts);
}

/**
 * Indirect-result form of the getter connection. A generic `wrappedValue`
 * getter returns through memory: the caller parks the result slot's address
 * in the indirect-result register, calls, then reads the words back:
 *
 *   x8 = &var_20h; getter(); x20 = var_28h; x2 = var_20h;
 *   if ((x2 == K1) && (x20 == K2)) ...
 *
 * Bind the slot pair to the field the getter reads and rewrite its readers:
 * the two-word compare against a small-string literal folds to
 * `self.field == "literal"`, an adjacent `(lo, hi)` call-argument pair
 * becomes the field, and any other read of the low word reads the field.
 * The binding ends at the first write to either slot, including its address
 * escaping (a setter reuses the same temporary). Returns the number of
 * statements removed (the address setup and the call), 0 when the shape
 * does not match.
 */
function connectIndirectGetter(
  list: AstNode[],
  callIdx: number,
  field: () => MemberAccessExpr,
  indirect: SwiftIndirectResult,
): number {
  // The result slot: the nearest preceding `x8 = &slot`, separated from
  // the call only by plain register writes (argument setup).
  let setupIdx = -1;
  let lo: string | undefined;
  for (let j = callIdx - 1; j >= 0 && callIdx - j <= 4; j--) {
    const write = variableWrite(list[j]);
    if (!write || containsObservableEffect(list[j])) break;
    const value = write.value as ExprNode | undefined;
    if (
      write.name === indirect.register &&
      value?.kind === AstKind.Unary &&
      (value as UnaryExpr).op === UnaryOperator.AddressOf &&
      (value as UnaryExpr).operand.kind === AstKind.VarRef
    ) {
      setupIdx = j;
      lo = ((value as UnaryExpr).operand as VarRefExpr).name;
      break;
    }
  }
  if (setupIdx < 0 || lo === undefined) return 0;
  const words = new Map<string, SwiftStringWord>([[lo, "lo"]]);
  const hi = indirect.nextWord(lo);
  if (hi !== undefined) words.set(hi, "hi");
  list.splice(callIdx, 1);
  list.splice(setupIdx, 1);
  rewriteIndirectResultReads(list, setupIdx, words, field);
  return 2;
}

function rewriteIndirectResultReads(
  list: AstNode[],
  start: number,
  words: Map<string, SwiftStringWord>,
  field: () => MemberAccessExpr,
): void {
  const slots = Array.from(words.keys());
  const wordOf = (expr: ExprNode): SwiftStringWord | undefined =>
    expr.kind === AstKind.VarRef
      ? words.get((expr as VarRefExpr).name)
      : undefined;
  const slotDies = (stmt: AstNode): boolean =>
    someAst(stmt, (node) =>
      (node.kind === AstKind.Assignment &&
        (node as AssignmentNode).target.kind === AstKind.VarRef &&
        slots.includes(
          ((node as AssignmentNode).target as VarRefExpr).name,
        )) ||
      (node.kind === AstKind.VariableDecl &&
        slots.includes((node as VariableDeclNode).name)) ||
      (node.kind === AstKind.Unary &&
        (node as UnaryExpr).op === UnaryOperator.AddressOf &&
        (node as UnaryExpr).operand.kind === AstKind.VarRef &&
        slots.includes(((node as UnaryExpr).operand as VarRefExpr).name)));
  for (let k = start; k < list.length; k++) {
    const stmt = list[k];
    // A register copy of a word carries the word along and stays as it is
    // (dead once its readers are rewritten); any other write to a tracked
    // register drops it.
    const write = variableWrite(stmt);
    if (write && !slots.includes(write.name)) {
      const word = write.value ? wordOf(write.value as ExprNode) : undefined;
      if (word) {
        words.set(write.name, word);
        continue;
      }
      words.delete(write.name);
    }
    if (stmt.kind === AstKind.If) {
      const node = stmt as IfNode;
      const folded = foldSwiftStringEquality(
        node.condition as ExprNode,
        wordOf,
        (expr) => reachingConstant(list, k, expr),
        field,
      );
      if (folded) node.condition = folded;
    }
    if (slotDies(stmt)) break;
    walkAst(stmt, (node) => {
      if (node.kind !== AstKind.Call) return;
      const args = (node as CallExpr).args;
      for (let a = 0; a + 1 < args.length; a++) {
        if (wordOf(args[a]) === "lo" && wordOf(args[a + 1]) === "hi") {
          args.splice(a, 2, field());
        }
      }
    });
    for (const [name, word] of words) {
      if (word === "lo") replaceVariableReads(stmt, name, () => field());
    }
  }
}

/** The constant a same-list read carries, through plain register copies. */
function reachingConstant(
  list: AstNode[],
  at: number,
  expr: ExprNode,
): ConstExpr | undefined {
  if (expr.kind === AstKind.Const) return expr as ConstExpr;
  if (expr.kind !== AstKind.VarRef) return undefined;
  const name = (expr as VarRefExpr).name;
  for (let j = at - 1; j >= 0; j--) {
    const stmt = list[j];
    const write = variableWrite(stmt);
    if (write?.name === name) {
      return write.value?.kind === AstKind.Const
        ? (write.value as ConstExpr)
        : undefined;
    }
    if (!write && childStatementLists(stmt).length > 0) return undefined;
  }
  return undefined;
}
