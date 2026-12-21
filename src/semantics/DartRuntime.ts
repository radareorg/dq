// src/semantics/DartRuntime.ts
// Fold Dart AOT (arm64) runtime idioms out of a structured function so the
// remaining statements read as the Dart source did:
//
//   * stack-overflow checks: `t = [THR + 0x38]; if (SP <= t) goto stub`, plus
//     the out-of-line `stub: call(); goto back` tails they jump to;
//   * Dart frame bookkeeping on the Dart stack pointer x15 (`x15 -= n`,
//     `fp = x15`, `x15 = fp`), which carries no source meaning;
//   * Smi untag-or-unbox `v = (x & ~1) >> 1; if (x & 1) v = [x + 7]` and Smi
//     tag-or-box `x = (v & 0x7fffffff) << 1; if (v != x >> 1) { x = alloc();
//     [x + 7] = v }`, rendered as unboxInt(x) / boxInt(v);
//   * `L: if (c) { ...; goto L; }` with L used only there, as `while (c)`.
//
// Register names follow runtime/vm/constants_arm64.h: THR=x26, SP=x15.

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
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  forEachStatementList,
  localFacts,
  rewriteExpressions,
  someAst,
  storeAddressExpression,
  variableReadNames,
  variableWrite as write,
  walkAst,
} from "../ast/AstTraversal.ts";

import { isBooleanShaped, negateExpression } from "../ast/Condition.ts";
import {
  ConstantExpression,
  IRConstant,
  type IRInstruction,
  TypeInfo,
} from "../ir/IR.ts";
import type { DartMethod, Radare2Interface } from "../r2/RadareInterface.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

// On ARM64 the Dart VM keeps null in x22. In the 16-byte aligned
// layout true and false occupy the next two slots after the null object.
// Require both addresses together so unrelated pointer offsets stay intact.
export function recoverDartBooleanSelections(body: BlockNode) {
  if (someAst(body, (n) => /^[xw]22$/.test(write(n)?.name ?? ""))) {
    return;
  }
  const offset = (expr: ExprNode) =>
    expr instanceof BinaryExpr && expr.op === BinaryOperator.Add &&
      expr.left instanceof VarRefExpr && expr.left.name === "x22" &&
      expr.right instanceof ConstExpr
      ? expr.right.value
      : undefined;
  rewriteExpressions(body, (expr) => {
    if (
      !(expr instanceof ConditionalExpr) || !isBooleanShaped(expr.condition)
    ) return expr;
    const yes = offset(expr.whenTrue), no = offset(expr.whenFalse);
    if (yes === 32 && no === 48) return expr.condition;
    if (yes === 48 && no === 32) return negateExpression(expr.condition);
    return expr;
  });
}

/** A null comparison alone gives no evidence about the non-null type.
 * The guarded Smi and Mint alternatives together establish an int. */
export function recoverDartNullable(fn: FunctionNode) {
  const [arg, ...rest] = fn.signature.parameters;
  if (!arg?.weakType || rest.length || arg.storage !== "x1") return;
  const statements = fn.body.statements;
  const tail = statements.at(-1);
  if (!(tail instanceof ReturnNode)) return;
  const compares = (node: AstNode | undefined) =>
    node instanceof BinaryExpr &&
    (node.op === BinaryOperator.Eq || node.op === BinaryOperator.Ne) &&
    varName(node.left) === arg.name && varName(node.right) === "x22";
  if (statements.length === 1 && compares(tail.expr)) {
    arg.type = new TypeInfo("Object?", 64);
    return;
  }
  const guard = statements.at(-2);
  if (
    !(guard instanceof IfNode) || !compares(guard.condition) ||
    statements.slice(0, -2).some((n) =>
      !(n instanceof VariableDeclNode) || n.initializer
    )
  ) return;
  const yes = guard.thenBlock.statements, no = guard.elseBlock?.statements;
  if (
    !no || yes.length !== 2 || no.length !== 1 ||
    !(guard.condition instanceof BinaryExpr) ||
    guard.condition.op !== BinaryOperator.Ne
  ) return;
  const unbox = write(yes[0]), copy = write(yes[1]), fallback = write(no[0]);
  if (
    !unbox || !(unbox.value instanceof CallExpr) ||
    unbox.value.callKind !== "dart-unbox" ||
    varName(unbox.value.args[0]) !== arg.name || !copy ||
    varName(copy.value) !== unbox.name ||
    !fallback || fallback.name !== copy.name ||
    !(fallback.value instanceof ConstExpr) ||
    varName(tail.expr) !== copy.name
  ) return;
  arg.type = new TypeInfo("int?", 64);
  tail.expr = new BinaryExpr(
    guard.addrRange,
    BinaryOperator.Coalesce,
    new VarRefExpr(guard.addrRange, arg.name, arg.type),
    fallback.value,
  );
  fn.body.statements = [tail];
}

const DART_SP = /^[wx]15$/i;
const DART_FP = /^(?:[wx]29|fp)$/i;

/** Strip casts and `signext` (sbfx/sbfiz width markers) around a value. */
function unwrap(e: AstNode | undefined): AstNode | undefined {
  for (;;) {
    if (e?.kind === AstKind.Cast) e = (e as CastExpr).expr;
    else if (
      e?.kind === AstKind.Binary && String((e as BinaryExpr).op) === "signext"
    ) e = (e as BinaryExpr).left;
    else return e;
  }
}

function varName(e: AstNode | undefined): string | undefined {
  const u = unwrap(e);
  return u?.kind === AstKind.VarRef ? (u as VarRefExpr).name : undefined;
}

function constOf(e: AstNode | undefined): number | undefined {
  const u = unwrap(e);
  return u?.kind === AstKind.Const &&
      typeof (u as ConstExpr).value === "number"
    ? (u as ConstExpr).value as number
    : undefined;
}

function binary(
  e: AstNode | undefined,
  ...ops: string[]
): BinaryExpr | undefined {
  const u = unwrap(e);
  return u?.kind === AstKind.Binary &&
      ops.includes(String((u as BinaryExpr).op))
    ? u as BinaryExpr
    : undefined;
}

/** In Dart ARM64 compressed mode the heap register supplies the high word. */
export function dartCompressedValue(
  expr: AstNode | undefined,
): ExprNode | undefined {
  if (!(expr instanceof BinaryExpr) || expr.op !== BinaryOperator.Add) return;
  const heap = (node: AstNode) =>
    node instanceof BinaryExpr && node.op === BinaryOperator.Shl &&
    node.left instanceof VarRefExpr && node.left.name === "x28" &&
    node.right instanceof ConstExpr && node.right.value === 32;
  if (heap(expr.right)) return expr.left as ExprNode;
  if (heap(expr.left)) return expr.right as ExprNode;
}

/** `[addr]` as either a MemExpr or a `*addr` unary. */
function loadAddress(e: AstNode | undefined): AstNode | undefined {
  const u = unwrap(e);
  if (u?.kind === AstKind.Deref) return (u as MemExpr).expr;
  if (u?.kind === AstKind.Unary && String((u as UnaryExpr).op) === "*") {
    return (u as UnaryExpr).operand;
  }
  return undefined;
}

/** `base + off` with a constant offset, either operand order. */
function basePlus(
  e: AstNode | undefined,
): { base: string; off: number } | undefined {
  const b = binary(e, "+");
  if (!b) return undefined;
  const lv = constOf(b.left), rv = constOf(b.right);
  const ln = varName(b.left), rn = varName(b.right);
  if (ln && rv !== undefined) return { base: ln, off: rv };
  if (rn && lv !== undefined) return { base: rn, off: lv };
  return undefined;
}

function thenOnly(stmt: AstNode): AstNode[] | undefined {
  if (stmt.kind !== AstKind.If) return undefined;
  const n = stmt as IfNode;
  if (n.elseBlock && n.elseBlock.statements.length) return undefined;
  return n.thenBlock.statements;
}

function isStackLimitLoad(stmt: AstNode): string | undefined {
  const w = write(stmt);
  const addr = w && loadAddress(w.value);
  const bp = addr && basePlus(addr);
  return bp && /^(?:[wx]26|thr)$/i.test(bp.base) && bp.off === 0x38
    ? w!.name
    : undefined;
}

const overflowStub =
  /^(?:sym\.)?(?:stub__iso_stub_|stub\.)StackOverflowShared(?:Without|With)FPURegsStub$/;

function overflowCall(stmt?: AstNode) {
  const expr = stmt instanceof ExprStmtNode && unwrap(stmt.expr);
  return expr instanceof CallExpr && !expr.callee &&
    overflowStub.test(expr.func) &&
    expr.args.every((arg) =>
      arg instanceof VarRefExpr || arg instanceof ConstExpr
    );
}

function removeStackChecks(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const limit = isStackLimitLoad(list[i]);
      if (!limit) continue;
      const check = list[i + 1];
      const body = thenOnly(check);
      const cond = check instanceof IfNode && binary(check.condition, "<=");
      if (
        !cond || !DART_SP.test(varName(cond.left) ?? "") ||
        varName(cond.right) !== limit ||
        body?.length !== 1
      ) continue;
      const only = body[0];
      if (only instanceof GotoNode) {
        const resume = list[i + 2];
        const tail = list.length - 3;
        const label = list[tail], back = list[tail + 2];
        if (
          !(resume instanceof LabelNode) || !(label instanceof LabelNode) ||
          label.name !== only.label ||
          gotoCount(stmts, label.name) !== 1 || !overflowCall(list[tail + 1]) ||
          !(back instanceof GotoNode) || back.label !== resume.name ||
          !(list[tail - 1] instanceof ReturnNode)
        ) continue;
        list.splice(tail, 3);
      } else if (!overflowCall(only)) continue;
      list.splice(i--, 2);
    }
  });
}

function isFrameNoise(stmt: AstNode): boolean {
  const w = write(stmt);
  if (!w) return false;
  if (DART_SP.test(w.name)) return true;
  return DART_FP.test(w.name) && DART_SP.test(varName(w.value) ?? "");
}

function removeFrameNoise(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (isFrameNoise(list[i])) list.splice(i, 1);
    }
  });
}

/** `(x & 0xfffffffe) >> 1` → x. */
function smiUntagOf(e: AstNode | undefined): string | undefined {
  const sh = binary(e, ">>", "asr");
  if (!sh || constOf(sh.right) !== 1) return undefined;
  const and = binary(sh.left, "&");
  if (!and) return sh.op === BinaryOperator.Sar ? varName(sh.left) : undefined;
  const [c, v] = constOf(and.left) !== undefined
    ? [constOf(and.left), varName(and.right)]
    : [constOf(and.right), varName(and.left)];
  return c !== undefined && (c >>> 0) === 0xfffffffe ? v : undefined;
}

/** `(v & 0x7fffffff) << 1` → v. */
function smiTagOf(e: AstNode | undefined): string | undefined {
  const sh = binary(e, "<<");
  if (!sh || constOf(sh.right) !== 1) return undefined;
  const and = binary(sh.left, "&");
  if (!and) return undefined;
  const [c, v] = constOf(and.left) !== undefined
    ? [constOf(and.left), varName(and.right)]
    : [constOf(and.right), varName(and.left)];
  return c === 0x7fffffff ? v : undefined;
}

function runtimeCall(stmt: AstNode, fn: string, arg: string): AstNode {
  const call = new CallExpr(stmt.addrRange, fn, [
    new VarRefExpr(stmt.addrRange, arg),
  ]);
  if (fn === "unboxInt") call.callKind = "dart-unbox";
  if (stmt.kind === AstKind.VariableDecl) {
    (stmt as VariableDeclNode).initializer = call;
  } else {
    (stmt as AssignmentNode).value = call;
  }
  return stmt;
}

/** Index of the next statement after `i` that is not a dead flag write. */
function skipDeadFlags(list: AstNode[], i: number, read: Set<string>): number {
  let j = i + 1;
  while (j < list.length) {
    const name = write(list[j])?.name;
    if (!name || !/^[nzcv]f$/.test(name) || read.has(name)) break;
    j++;
  }
  return j;
}

function foldSmiBoxing(stmts: AstNode[]): void {
  const read = variableReadNames(stmts);
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const w = write(list[i]);
      const j = skipDeadFlags(list, i, read);
      const body = j < list.length ? thenOnly(list[j]) : undefined;
      if (!w || !body) continue;
      const cond = (list[j] as IfNode).condition;
      // v = untag(x); if ((x & 1) != 0) { v = [x + 7]; }
      const tagged = smiUntagOf(w.value);
      if (tagged && tagged !== w.name && body.length === 1) {
        const ne = binary(cond, "!=");
        const bit = ne && binary(ne.left, "&");
        const inner = write(body[0]);
        const field = inner && basePlus(loadAddress(inner.value));
        if (
          ne && constOf(ne.right) === 0 && bit &&
          varName(bit.left) === tagged &&
          constOf(bit.right) === 1 && inner?.name === w.name &&
          field?.base === tagged && field.off === 7
        ) {
          runtimeCall(list[i], "unboxInt", tagged);
          list.splice(i + 1, j - i);
          continue;
        }
      }
      // x = tag(v); if (v != (x >> 1)) { [x = alloc();] [x + 7] = v; }
      const raw = smiTagOf(w.value);
      if (raw) {
        const ne = binary(cond, "!=");
        const back = ne && binary(ne.right, ">>", "asr");
        const shapeOk = ne && varName(ne.left) === raw && back &&
          varName(back.left) === w.name && constOf(back.right) === 1;
        const bodyOk = body.every((s) => {
          const iw = write(s);
          if (iw) {
            return iw.name === w.name &&
              unwrap(iw.value)?.kind === AstKind.Call;
          }
          if (s.kind !== AstKind.Assignment) return false;
          const field = basePlus(loadAddress((s as AssignmentNode).target));
          return field?.base === w.name && field.off === 7 &&
            varName((s as AssignmentNode).value) === raw;
        });
        if (shapeOk && bodyOk) {
          runtimeCall(list[i], "boxInt", raw);
          list.splice(i + 1, j - i);
        }
      }
    }
  });
}

function gotoCount(stmts: AstNode[], label: string): number {
  return countAst(stmts, (n) => n instanceof GotoNode && n.label === label);
}

/** `L: if (c) { body; goto L; }` → `while (c) { body }` when L has one user. */
function recoverWhileLoops(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      if (list[i].kind !== AstKind.Label) continue;
      const label = (list[i] as LabelNode).name;
      const body = thenOnly(list[i + 1]);
      const last = body?.[body.length - 1];
      if (
        !body || last?.kind !== AstKind.Goto ||
        (last as GotoNode).label !== label || gotoCount(stmts, label) !== 1
      ) continue;
      const iff = list[i + 1] as IfNode;
      const loop = new LoopNode(
        iff.addrRange,
        LoopType.While,
        undefined,
        iff.condition,
        undefined,
        new BlockNode(iff.thenBlock.addrRange, body.slice(0, -1)),
      );
      list.splice(i, 2, loop);
    }
  });
}

/** Drop labels that no goto refers to any more. */
function removeDeadLabels(stmts: AstNode[]): void {
  const used = new Set<string>();
  someAst(stmts, (n) => {
    if (n.kind === AstKind.Goto) used.add((n as GotoNode).label);
    return false;
  });
  forEachStatementList(stmts, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (
        list[i].kind === AstKind.Label && !used.has((list[i] as LabelNode).name)
      ) list.splice(i, 1);
    }
  });
}

/** `B + (I << 2)`: the byte offset of compressed element I of array B. */
function elementBase(
  e: AstNode | undefined,
): { base: ExprNode; index: ExprNode } | undefined {
  const add = binary(e, "+");
  if (!add) return undefined;
  for (const [b, i] of [[add.left, add.right], [add.right, add.left]]) {
    const sh = binary(i, "<<");
    if (sh && constOf(sh.right) === 2 && varName(b)) {
      return { base: b as ExprNode, index: sh.left as ExprNode };
    }
  }
  return undefined;
}

function readsVar(node: AstNode, name: string): boolean {
  if (node.kind === AstKind.Assignment) {
    const a = node as AssignmentNode;
    return readsVar(a.value, name) ||
      (a.target.kind !== AstKind.VarRef && readsVar(a.target, name));
  }
  return someAst(
    node,
    (n) => n.kind === AstKind.VarRef && (n as VarRefExpr).name === name,
  );
}

/** Whether `name` is read in list[from..] before being written again. */
function liveAfter(list: AstNode[], from: number, name: string): boolean {
  for (let k = from; k < list.length; k++) {
    if (readsVar(list[k], name)) return true;
    if (write(list[k])?.name === name) return false;
    if (list[k].kind === AstKind.Return) return false;
    if (
      list[k].kind !== AstKind.Assignment &&
      list[k].kind !== AstKind.ExprStmt &&
      list[k].kind !== AstKind.VariableDecl
    ) {
      return true; // control flow: give up
    }
  }
  return true;
}

/**
 * Compressed Dart arrays keep element I at `B + 0x10 + 4*I`; with the heap
 * tag that is `[B + (I << 2) + 15]`. Fold the address temporary into `B[I]`
 * for loads (dropping the following decompress) and stores.
 */
function foldArrayElements(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const t = write(list[i]);
      const el = t && elementBase(t.value);
      if (!t || !el) continue;
      const next = list[i + 1];
      const nw = write(next);
      const load = nw && basePlus(loadAddress(nw.value));
      const store = !nw && next.kind === AstKind.Assignment
        ? basePlus(loadAddress((next as AssignmentNode).target))
        : undefined;
      const hit = load ?? store;
      if (!hit || hit.base !== t.name || hit.off !== 15) continue;
      if (nw?.name !== t.name && liveAfter(list, i + 2, t.name)) continue;
      const access = new ArrayAccessExpr(next.addrRange, el.base, el.index);
      if (load) {
        if (next.kind === AstKind.VariableDecl) {
          (next as VariableDeclNode).initializer = access;
        } else (next as AssignmentNode).value = access;
        // `x = decompress(x)` right after is part of reading the element.
        const after = list[i + 2] && write(list[i + 2]);
        if (
          after?.name === nw!.name &&
          varName(dartCompressedValue(after.value)) === nw!.name
        ) list.splice(i + 2, 1);
      } else {
        (next as AssignmentNode).target = access;
      }
      list.splice(i, 1);
      i--;
    }
  });
}

/** `[B + off]` store target with a constant offset. */
function storeSlot(stmt: AstNode): { base: string; off: number } | undefined {
  if (stmt.kind !== AstKind.Assignment) return undefined;
  return basePlus(loadAddress((stmt as AssignmentNode).target));
}

/**
 * A run of constant element stores `[B + 15 + 4*k] = C_k` (each value either
 * literal or staged through a scratch register) initializes the compressed
 * list B; render it as `setAll(B, 0, C_0, C_1, ...)`, like Dart's
 * List.setAll.
 */
function foldListLiterals(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i < list.length; i++) {
      const values: ExprNode[] = [];
      const temps = new Set<string>();
      let base: string | undefined;
      let j = i;
      while (j < list.length) {
        let k = j;
        let value: ExprNode | undefined;
        const staged = write(list[k]);
        if (staged && unwrap(staged.value)?.kind === AstKind.Const) {
          const slot = k + 1 < list.length ? storeSlot(list[k + 1]) : undefined;
          if (
            !slot ||
            varName((list[k + 1] as AssignmentNode).value) !== staged.name
          ) {
            break;
          }
          value = staged.value as ExprNode;
          temps.add(staged.name);
          k++;
        } else {
          const v = list[k].kind === AstKind.Assignment
            ? unwrap((list[k] as AssignmentNode).value)
            : undefined;
          if (v?.kind !== AstKind.Const) break;
          value = v as ExprNode;
        }
        const slot = storeSlot(list[k]);
        if (!slot || slot.off !== 15 + 4 * values.length) break;
        if (base !== undefined && slot.base !== base) break;
        if (temps.has(slot.base)) break;
        base = slot.base;
        values.push(value!);
        j = k + 1;
      }
      if (values.length < 3 || base === undefined) continue;
      if ([...temps].some((t) => liveAfter(list, j, t))) continue;
      const range = list[i].addrRange;
      const call = new CallExpr(range, "setAll", [
        new VarRefExpr(range, base),
        new ConstExpr(range, 0),
        ...values,
      ]);
      list.splice(i, j - i, new ExprStmtNode(range, call));
    }
  });
}

/** Decoded ObjectPool slot at an absolute address, when known. */
export type DartPoolLookup = (
  addr: number,
) => { kind: string; name: string } | undefined;

const POOL_STRING_KINDS = new Set([
  "string",
  "one_byte_string",
  "two_byte_string",
]);

/** Resolve only the read itself. Keep stores, address-taking and casts. */
function resolvePoolStrings(body: BlockNode, lookup: DartPoolLookup): void {
  rewriteExpressions(body, (node, parent, key) => {
    const addr = storeAddressExpression(node);
    if (
      !addr || parent instanceof AssignmentNode && key === "target" ||
      parent instanceof UnaryExpr && parent.op === UnaryOperator.AddressOf ||
      node instanceof MemExpr && node.hardwareRegister
    ) return node;
    const name = varName(addr);
    const value = constOf(addr) ??
      (name && /^0x[0-9a-f]+$/i.test(name) ? Number(name) : undefined);
    if (value === undefined || !Number.isSafeInteger(value)) return node;
    const ref = lookup(value);
    return ref && POOL_STRING_KINDS.has(ref.kind)
      ? new ConstExpr(node.addrRange, ref.name)
      : node;
  });
}

/**
 * Loop-head stack checks structured the other way round:
 * `t = [THR + 0x38]; [L:] if (SP > t) { body } stub(); goto L;` → `body`.
 */
function removeInvertedStackChecks(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i < list.length; i++) {
      const limit = isStackLimitLoad(list[i]);
      if (!limit) continue;
      let j = i + 1;
      const label = list[j]?.kind === AstKind.Label
        ? (list[j++] as LabelNode).name
        : undefined;
      const iff = list[j];
      const body = iff && thenOnly(iff);
      const cond = body && binary((iff as IfNode).condition, ">");
      if (
        !cond || !DART_SP.test(varName(cond.left) ?? "") ||
        varName(cond.right) !== limit
      ) continue;
      if (!overflowCall(list[j + 1])) continue;
      let end = j + 2;
      if (label) {
        const back = list[end];
        if (
          !(back instanceof GotoNode) || back.label !== label ||
          gotoCount(stmts, label) !== 1
        ) continue;
        end++;
      }
      list.splice(i, end - i, ...body!);
      i += body!.length - 1;
    }
  });
}

/** `(x & (heap >> 32)) == 0`-style test of the write-barrier mask. */
function isBarrierMaskTest(e: AstNode | undefined): boolean {
  return someAst(unwrap(e), (n) => {
    const sh = binary(n, ">>");
    return !!sh && /^[wx]28$/i.test(varName(sh.left) ?? "") &&
      constOf(sh.right) === 32;
  });
}

/**
 * Generational write barrier after a heap store of `v`:
 * `if ((v & 1) != 0) { ...tag loads...; if ((t & (heap >> 32)) == 0) goto L;
 * stub(); } L:` — a GC detail with no source meaning.
 */
function removeWriteBarriers(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const body = thenOnly(list[i]);
      if (!body || body.length < 2) continue;
      const ne = binary((list[i] as IfNode).condition, "!=");
      const bit = ne && binary(ne.left, "&");
      if (!bit || constOf(bit.right) !== 1 || constOf(ne!.right) !== 0) {
        continue;
      }
      if (
        !body.some((s) =>
          s.kind === AstKind.If &&
          isBarrierMaskTest((s as IfNode).condition)
        )
      ) continue;
      const calls = body.filter((s) =>
        someAst(s, (n) => n.kind === AstKind.Call)
      );
      if (calls.length !== 1) continue;
      list.splice(i, 1);
    }
  });
  someAst(stmts, (n) => {
    if (n.kind === AstKind.Loop) removeLoopWriteBarrier(n as LoopNode);
    return false;
  });
}

/** A barrier tag load or mask: `[v - 1]`, `(a & (b >> 2))`. */
function isBarrierTagStatement(stmt: AstNode): boolean {
  const w = write(stmt);
  if (!w) return false;
  const at = basePlus(loadAddress(w.value));
  if (at && at.off === -1) return true;
  const and = binary(w.value, "&");
  const sh = and && (binary(and.right, ">>") ?? binary(and.left, ">>"));
  return !!sh && constOf(sh.right) === 2;
}

function isContinueOnly(stmt: AstNode | undefined): boolean {
  const body = stmt && thenOnly(stmt);
  return !!body && body.length === 1 && body[0].kind === AstKind.Continue;
}

/**
 * The same barrier at the end of a loop body, structured as
 * `if ((v & 1) == 0) continue; if ((t & (heap >> 32)) == 0) continue;
 * stub(); continue;`, with its tag loads hoisted into the loop update.
 */
function removeLoopWriteBarrier(loop: LoopNode): void {
  const body = loop.body.statements;
  const n = body.length;
  if (n < 4) return;
  const eq = binary((body[n - 4] as IfNode).condition, "==");
  const bit = eq && binary(eq.left, "&");
  if (
    !isContinueOnly(body[n - 4]) || !bit || constOf(bit.right) !== 1 ||
    !isContinueOnly(body[n - 3]) ||
    !isBarrierMaskTest((body[n - 3] as IfNode).condition) ||
    !someAst(body[n - 2], (x) => x.kind === AstKind.Call) ||
    body[n - 1].kind !== AstKind.Continue
  ) return;
  body.splice(n - 4, 4);
  // A bump of a register the body recomputes is lifting noise.
  const recomputedBump = (stmt: AstNode | undefined): boolean => {
    const w = stmt && write(stmt);
    const add = w && binary(w.value, "+");
    return !!add && varName(add.left) === w!.name &&
      constOf(add.right) !== undefined &&
      body.some((st) => write(st)?.name === w!.name);
  };
  if (loop.iter?.kind === AstKind.Block) {
    const iter = (loop.iter as BlockNode).statements;
    for (let i = iter.length - 1; i >= 0; i--) {
      if (isBarrierTagStatement(iter[i]) || recomputedBump(iter[i])) {
        iter.splice(i, 1);
      }
    }
  }
  if (recomputedBump(loop.init)) loop.init = undefined;
}

/** Rewrite Dart AOT runtime idioms in place. */
export function recoverDartRuntime(
  body: BlockNode,
  poolLookup?: DartPoolLookup,
): void {
  const stmts = body.statements;
  if (poolLookup) resolvePoolStrings(body, poolLookup);
  removeStackChecks(stmts);
  removeInvertedStackChecks(stmts);
  removeWriteBarriers(stmts);
  removeFrameNoise(stmts);
  foldSmiBoxing(stmts);
  foldArrayElements(stmts);
  foldListLiterals(stmts);
  removeDeadLabels(stmts);
  recoverWhileLoops(stmts);
}

// A shared continuation can be duplicated by structuring. Remove the
// runtime edge while its call target and both successors are still known.
export function recoverDartStackGuard(
  cfg: import("../r2/RadareInterface.ts").FunctionCFG,
  entry: number,
  nameAt: (addr: number) => string | undefined,
) {
  const head = cfg.blocks.find((b) => b.addr === entry);
  if (
    !head || head.fail === entry || head.succs.length !== 2 ||
    head.jump === head.fail || head.fail === undefined ||
    !head.succs.includes(head.fail) || head.jump === undefined ||
    !head.succs.includes(head.jump) ||
    head.switchOp || cfg.exceptionHandlers?.length
  ) return cfg;
  const [load, cmp, branch] = head.ops.slice(-3);
  if (
    !/^ldr x16, \[x26, (?:0x38|56|0x48|72)\]$/.test(load?.opcode ?? "") ||
    cmp?.opcode !== "cmp x15, x16" || !branch?.opcode?.startsWith("b.ls ") ||
    branch.jump !== head.jump
  ) return cfg;
  const stub = cfg.blocks.find((b) => b.addr === head.jump);
  if (
    !cfg.blocks.some((b) => b.addr === head.fail) || !stub || stub === head ||
    stub.ops.length !== 2 || stub.succs.length !== 1 ||
    stub.succs[0] !== head.fail ||
    cfg.blocks.some((b) => b !== head && b.succs.includes(stub.addr))
  ) return cfg;
  const [call, resume] = stub.ops;
  if (
    !resume.opcode?.startsWith("b ") || resume.jump !== head.fail ||
    !call.opcode?.startsWith("bl ") ||
    call.jump === undefined ||
    !overflowStub.test(nameAt(call.jump) ?? "")
  ) return cfg;
  const body = head.fail;
  return {
    ...cfg,
    blocks: cfg.blocks.filter((b) => b !== stub).map((b) =>
      b !== head ? b : {
        ...head,
        ops: head.ops.slice(0, -3),
        succs: [body],
        jump: body,
        fail: undefined,
        edgeProvenance: [],
      }
    ),
  };
}

// The Dart ARM64 result register is not a leading C argument. Bound
// recovery to register inputs proved by both the call setup and metadata.
export function recoverDartCall(
  call: IRInstruction,
  prefix: readonly IRInstruction[],
  client: Pick<
    Radare2Interface,
    "getDartFunction" | "getDartMethod" | "resolveDartPoolRef"
  >,
) {
  let prev = prefix.at(-1);
  if (
    !prev || prev.endAddr !== call.addr || prev.unlifted?.length ||
    call.unlifted?.length ||
    call.mnemonic !== "bl" || call.callTargetAddr === undefined ||
    call.conditionalCall ||
    call.explicitCallArgs || call.sourceCall
  ) return;
  const target = client.getDartFunction?.(call.callTargetAddr);
  if (!target?.signature) return;
  const earlier = prefix.at(-2);
  if (earlier && earlier.endAddr === prev.addr && !earlier.unlifted?.length) {
    // Saving a live result to a frame slot leaves the receiver intact.
    if (/^stur x0, \[x29, -(?:0x[0-9a-f]+|[0-9]+)\]$/.test(prev.disasm ?? "")) {
      prev = earlier;
    } else if (
      prev.disasm === "mov x1, x22" && earlier.disasm === "mov x2, x0"
    ) {
      const method = client.getDartMethod?.(call.callTargetAddr);
      if (
        method?.kind !== "Constructor" ||
        !target.signature.endsWith("(" + method.owner + ")") ||
        target.name !== "method." + method.owner + "." + method.name
      ) return;
      call.callStorage = {
        ...call.callStorage,
        argumentRegisters: ["x1", "x2"],
      };
      return;
    }
  }
  const load = /^ldr x1, \[x27, (0x[0-9a-f]+|[0-9]+)\]$/.exec(
    prev.disasm ?? "",
  );
  if (!load) return;
  if (!/^[^()]+\((?:dynamic|String|Object\??)\)$/.test(target.signature)) {
    if (!target.name?.includes(".get:")) return;
    const method = client.getDartMethod?.(call.callTargetAddr);
    if (
      !method || method.kind !== "GetterFunction" ||
      !/^_StringBase@\d+$/.test(method.owner) ||
      !target.signature.endsWith("(" + method.owner + ")")
    ) return;
  }
  const offset = Number(load[1]);
  const slot = client.resolveDartPoolRef?.(offset);
  if (!slot || !POOL_STRING_KINDS.has(slot.kind)) return;
  const literal = new IRConstant(offset, 64, new TypeInfo("String", 64));
  literal.resolvedString = slot.name;
  call.explicitCallArgs = [new ConstantExpression(literal)];
}

// A heap reference is tagged, so the load displacement is one below the slot.
function dartSlot(expr: ExprNode) {
  const compressed = dartCompressedValue(expr);
  const load = compressed ?? expr;
  const address = loadAddress(load);
  if (
    !(address instanceof BinaryExpr) || address.op !== BinaryOperator.Add ||
    !(load instanceof MemExpr || load instanceof UnaryExpr) ||
    load instanceof MemExpr && load.hardwareRegister ||
    !(address.right instanceof ConstExpr) ||
    typeof address.right.value !== "number"
  ) return;
  const bytes = compressed ? 4 : 8;
  if ((load.integer?.bits ?? load.typeInfo?.size) !== bytes * 8) return;
  return { receiver: address.left, offset: address.right.value + 1, bytes };
}

// Older getters pass the receiver on the Dart stack, newer ones use R1.
function recoverDartGetter(fn: FunctionNode, method: DartMethod) {
  const [ret, other] = fn.body.statements;
  if (other || !(ret instanceof ReturnNode) || !ret.expr) return;
  const slot = dartSlot(ret.expr);
  if (!slot) return;
  const field = method.field;
  if (!field || slot.bytes !== field.bytes || slot.offset !== field.offset) {
    return;
  }
  const receiver = slot.receiver;
  const [arg, ...rest] = fn.signature.parameters;
  const stack = loadAddress(receiver);
  if (stack instanceof VarRefExpr && stack.name === "x15") {
    if ((receiver.integer?.bits ?? receiver.typeInfo?.size) !== 64) return;
  } else if (
    !arg || rest.length || arg.storage !== "x1" ||
    !(receiver instanceof VarRefExpr) || receiver.name !== arg.name
  ) return;
  const owner = method.owner.replace(/@\d+$/, "");
  const name = field.name.replace(/@\d+$/, "");
  if (![owner, name].every((n) => /^[a-zA-Z_$][\w$]*$/.test(n))) return;
  const type = new TypeInfo(owner, 64);
  fn.signature.parameters = [{ name: "receiver", type }];
  fn.name = fn.signature.name = owner + "_get_" + name;
  ret.expr = new MemberAccessExpr(
    ret.addrRange,
    new VarRefExpr(ret.addrRange, "receiver", type),
    name,
  );
}

// Keep bare register recovery inside a single expression. Calls can clobber
// R1, and stack arguments in older snapshots have a different order.
export function recoverDartFields(
  fn: FunctionNode,
  addr: number,
  client: Pick<Radare2Interface, "getDartMethod" | "getDartFunction">,
) {
  if (
    !someAst(
      fn.body,
      (n) => n instanceof ExprNode && !!storeAddressExpression(n),
    )
  ) return;
  const target = client.getDartFunction?.(addr);
  if (!target?.name?.startsWith("method.") || !target.signature) return;
  const method = client.getDartMethod?.(addr);
  if (
    !method ||
    target.name !==
      "method." + (method.owner + "." + method.name).replace(/@/g, "_") ||
    !target.signature.endsWith("(" + method.owner + ")")
  ) return;
  if (method.kind === "ImplicitGetter") return recoverDartGetter(fn, method);
  const fields = method.instanceFields;
  if (!fields || fn.signature.parameters.length > 1) return;
  const [arg] = fn.signature.parameters;
  if (
    arg ? arg.storage !== "x1" : fn.body.statements.length !== 1 ||
      !(fn.body.statements[0] instanceof ReturnNode)
  ) return;
  const name = arg?.name ?? "x1";
  const facts = localFacts(fn.body);
  if (
    facts.assigned.has(name) || facts.addressTaken.has(name) ||
    facts.declarations.has(name)
  ) return;
  let changed = false, clobbered = false;
  rewriteExpressions(fn.body, (expr, parent, key) => {
    if (expr instanceof CallExpr && !arg) clobbered = true;
    if (
      clobbered || parent instanceof AssignmentNode && key === "target" ||
      parent instanceof UnaryExpr && parent.op === UnaryOperator.AddressOf
    ) return expr;
    const slot = dartSlot(expr);
    if (
      !slot || !(slot.receiver instanceof VarRefExpr) ||
      slot.receiver.name !== name
    ) return expr;
    const field = fields.get(slot.offset);
    if (!field || field.bytes !== slot.bytes) return expr;
    const member = field.name.replace(/@\d+$/, "");
    if (!/^[a-zA-Z_$][\w$]*$/.test(member)) return expr;
    changed = true;
    return new MemberAccessExpr(expr.addrRange, slot.receiver, member);
  });
  if (changed && !arg) {
    fn.signature.parameters = [{
      name,
      storage: "x1",
      type: new TypeInfo(method.owner.replace(/@\d+$/, ""), 64),
    }];
  }
}

export function recoverDartSdkCalls(
  body: BlockNode,
  client: Pick<Radare2Interface, "getDartMethod" | "getDartFunction">,
) {
  const results = new Set<AstNode>();
  rewriteExpressions(body, (call) => {
    if (
      !(call instanceof CallExpr) || call.callee ||
      call.targetAddr === undefined
    ) return call;
    const [arg] = call.args;
    // A literal receiver establishes String even when the VM return type is dynamic.
    const literal = call.args.length === 1 && arg instanceof ConstExpr &&
      typeof arg.value === "string" && !arg.literalKind;
    // Non-generic typed list factories receive a hidden null type vector in R1.
    const factory = call.args.length === 2 && varName(arg) === "x22" &&
      call.argumentStorage?.join() === "x1,x2";
    if (!literal && !factory) return call;
    const target = client.getDartFunction?.(call.targetAddr);
    if (!target?.name || literal && !target.name.endsWith(".get:codeUnits")) {
      return call;
    }
    const method = client.getDartMethod?.(call.targetAddr);
    if (
      !method ||
      target.name !==
        "method." + (method.owner + "." + method.name).replace(/@/g, "_")
    ) return call;
    if (
      literal && method.library === "dart:core" &&
      method.kind === "GetterFunction" &&
      /^_StringBase@\d+$/.test(method.owner)
    ) {
      const units = new MemberAccessExpr(
        call.addrRange,
        arg,
        "codeUnits",
        new TypeInfo("List<int>", 64),
      );
      results.add(units);
      return units;
    }
    if (
      factory && method.library === "dart:typed_data" &&
      method.kind === "Constructor" &&
      method.name === method.owner + ".fromList"
    ) {
      call.func = method.name;
      call.args = call.args.slice(1);
      call.argumentStorage = ["x2"];
      call.typeInfo = new TypeInfo(method.owner, 64);
      results.add(call);
    }
    return call;
  });
  if (!results.size) return;
  const { assigned, addressTaken } = localFacts(body);
  const stable = new Map<string, TypeInfo>();
  walkAst(body, (node) => {
    if (node instanceof VarRefExpr) {
      const type = stable.get(node.name);
      if (type) {
        node.typeInfo = type;
        results.add(node);
      }
    }
    if (!(node instanceof VariableDeclNode) || addressTaken.has(node.name)) {
      return;
    }
    const init = node.initializer;
    if (!init?.typeInfo || !results.has(init)) return;
    if (assigned.has(node.name)) node.typeInfo = new TypeInfo("Object?", 64);
    else {
      node.typeInfo = init.typeInfo;
      stable.set(node.name, init.typeInfo);
    }
  }, "post");
}
