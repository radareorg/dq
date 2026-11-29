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
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  astChildren,
  forEachStatementList,
  someAst,
} from "../ast/AstTraversal.ts";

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

/** The written variable and value of `v = e` / `T v = e`. */
function write(stmt: AstNode): { name: string; value?: AstNode } | undefined {
  if (stmt.kind === AstKind.Assignment) {
    const n = stmt as AssignmentNode;
    const name = varName(n.target);
    return name ? { name, value: n.value } : undefined;
  }
  if (stmt.kind === AstKind.VariableDecl) {
    const n = stmt as VariableDeclNode;
    return { name: n.name, value: n.initializer };
  }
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

/** `if (SP <= limit) { goto L | call(...) }` for the given limit register. */
function stackCheckTarget(
  stmt: AstNode,
  limit: string,
): string | null | undefined {
  const body = thenOnly(stmt);
  const cond = binary((stmt as IfNode).condition, "<=");
  if (!body || !cond) return undefined;
  if (
    !DART_SP.test(varName(cond.left) ?? "") || varName(cond.right) !== limit
  ) {
    return undefined;
  }
  if (body.length !== 1) return undefined;
  const only = body[0];
  if (only.kind === AstKind.Goto) return (only as GotoNode).label;
  const call = only.kind === AstKind.ExprStmt
    ? unwrap((only as ExprStmtNode).expr)
    : write(only)?.value;
  return call && unwrap(call)?.kind === AstKind.Call ? null : undefined;
}

function removeStackChecks(stmts: AstNode[], stubLabels: Set<string>): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const limit = isStackLimitLoad(list[i]);
      if (!limit) continue;
      const target = stackCheckTarget(list[i + 1], limit);
      if (target === undefined) continue;
      if (target) stubLabels.add(target);
      list.splice(i, 2);
      i--;
    }
  });
}

/** Drop `stub: call(...); goto back;` tails reached only from stack checks. */
function removeStubTails(stmts: AstNode[], stubLabels: Set<string>): void {
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 2 < list.length; i++) {
      const label = list[i];
      if (
        label.kind !== AstKind.Label ||
        !stubLabels.has((label as LabelNode).name) ||
        list[i + 2].kind !== AstKind.Goto
      ) continue;
      const call = list[i + 1].kind === AstKind.ExprStmt
        ? unwrap((list[i + 1] as ExprStmtNode).expr)
        : write(list[i + 1])?.value;
      if (unwrap(call)?.kind !== AstKind.Call) continue;
      list.splice(i, 3);
      i--;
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
  if (!and) return undefined;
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
  const read = new Set<string>();
  const collect = (n: AstNode | undefined): void => {
    if (!n) return;
    if (n.kind === AstKind.VarRef) {
      read.add((n as VarRefExpr).name);
      return;
    }
    if (n.kind === AstKind.Assignment) {
      const a = n as AssignmentNode;
      collect(a.value);
      if (a.target.kind !== AstKind.VarRef) collect(a.target);
      return;
    }
    for (const child of astChildren(n)) collect(child);
  };
  stmts.forEach(collect);
  forEachStatementList(stmts, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const w = write(list[i]);
      const j = skipDeadFlags(list, i, read);
      const body = j < list.length ? thenOnly(list[j]) : undefined;
      if (!w || !body) continue;
      const cond = (list[j] as IfNode).condition;
      // v = untag(x); if ((x & 1) != 0) { v = [x + 7]; }
      const tagged = smiUntagOf(w.value);
      if (tagged && body.length === 1) {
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
  let count = 0;
  someAst(stmts, (n) => {
    if (n.kind === AstKind.Goto && (n as GotoNode).label === label) count++;
    return false;
  });
  return count;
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
        const dec = after && binary(after.value, "+");
        if (
          after?.name === nw!.name && dec &&
          varName(dec.left) === nw!.name &&
          binary(dec.right, "<<") &&
          /^[wx]28$/i.test(varName(binary(dec.right, "<<")!.left) ?? "")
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

/** Rewrite Dart AOT runtime idioms in place. */
export function recoverDartRuntime(body: BlockNode): void {
  const stmts = body.statements;
  const stubLabels = new Set<string>();
  removeStackChecks(stmts, stubLabels);
  removeStubTails(stmts, stubLabels);
  removeFrameNoise(stmts);
  foldSmiBoxing(stmts);
  foldArrayElements(stmts);
  foldListLiterals(stmts);
  removeDeadLabels(stmts);
  recoverWhileLoops(stmts);
}
