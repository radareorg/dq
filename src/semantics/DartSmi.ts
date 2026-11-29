// src/semantics/DartSmi.ts
// Decide which integer constants of a Dart AOT function are NOT Smi literals.
//
// A Smi is stored tagged (`value << 1`), so a constant written into an object
// slot, passed to a stub or compared with a tagged register reads better
// decoded. Dart AOT also keeps plenty of values untagged in registers: Smi
// payloads after `asr #1`, unboxed int fields (64-bit loads with compressed
// pointers), loop counters and the bytes those feed. A constant meeting one of
// those values is a plain machine integer, and decoding it misreports it
// (`x ^ 0x54` shown as `x ^ 42`, a loop bound of 28 shown as 14). This pass
// tracks a coarse tagged/untagged kind per register through the function in
// source order and returns the constants that must render raw.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  MemExpr,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";

type Kind = "tagged" | "untagged" | "unknown";

const COMPARE_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);
const BITWISE_OPS = new Set(["^", "|", "&"]);
// Frame, stack, thread and pool registers hold no Dart values.
const MACHINE_BASE = /^(?:[wx](?:15|26|27|29|31)|sp|fp|thr|pp)$/i;

function constValue(e: ExprNode): number | undefined {
  return e.kind === AstKind.Const && typeof (e as ConstExpr).value === "number"
    ? (e as ConstExpr).value as number
    : undefined;
}

function isHeapShift(e: ExprNode): boolean {
  if (e.kind !== AstKind.Binary) return false;
  const b = e as BinaryExpr;
  return String(b.op) === "<<" && b.left.kind === AstKind.VarRef &&
    /^[wx]28$/i.test((b.left as VarRefExpr).name) && constValue(b.right) === 32;
}

class SmiAnalysis {
  /** Kinds of every non-constant definition seen for each register. */
  private defs = new Map<string, Set<Kind>>();
  /** Kind of the most recent definition along the walk. */
  private env = new Map<string, Kind>();
  /** Register currently holding a constant that has not been used yet. */
  private pending = new Map<string, ConstExpr>();
  private marking = false;
  readonly raw = new Set<ConstExpr>();
  /** Raw constants that are bitwise operands (keys, masks): shown in hex. */
  readonly bitwise = new Set<ConstExpr>();

  run(fn: FunctionNode): Set<ConstExpr> {
    // Pass one summarizes definitions; pass two marks with that summary, so a
    // loop condition rendered before its body still sees the body's updates.
    this.walkBlock(fn.body);
    this.env.clear();
    this.pending.clear();
    this.marking = true;
    this.walkBlock(fn.body);
    return this.raw;
  }

  private summary(name: string): Kind {
    const kinds = this.defs.get(name);
    if (!kinds || kinds.size !== 1) return "unknown";
    return [...kinds][0];
  }

  private varKind(name: string): Kind {
    const local = this.env.get(name);
    return local && local !== "unknown" ? local : this.summary(name);
  }

  kindOf(e: ExprNode): Kind {
    switch (e.kind) {
      case AstKind.VarRef:
        return this.varKind((e as VarRefExpr).name);
      case AstKind.Deref: {
        // With compressed pointers every tagged slot is 32 bits wide; a 64-bit
        // read of an object field is an unboxed int (or double).
        const m = e as MemExpr;
        const bits = (m.typeInfo as any)?.size;
        const base = m.expr.kind === AstKind.Binary
          ? (m.expr as BinaryExpr).left
          : m.expr;
        if (
          bits === 64 && base.kind === AstKind.VarRef &&
          !MACHINE_BASE.test((base as VarRefExpr).name)
        ) {
          return "untagged";
        }
        return "unknown";
      }
      case AstKind.Binary: {
        const b = e as BinaryExpr;
        const op = String(b.op);
        const rv = constValue(b.right);
        if (op === "+" && (isHeapShift(b.left) || isHeapShift(b.right))) {
          return "tagged"; // decompress()
        }
        if ((op === ">>" || op === "asr") && rv === 1) return "untagged";
        if (op === "<<" && rv === 1) return "tagged";
        const l = this.kindOf(b.left);
        const r = rv !== undefined ? "unknown" : this.kindOf(b.right);
        if (BITWISE_OPS.has(op) && (l === "untagged" || r === "untagged")) {
          return "untagged";
        }
        // A counter stepping by one is untagged; a Smi counter steps by two.
        if ((op === "+" || op === "-") && rv === 1 && l !== "tagged") {
          return "untagged";
        }
        return "unknown";
      }
      default:
        return "unknown";
    }
  }

  /** Visit an expression: resolve pending constants and mark comparisons. */
  private visitExpr(e: AstNode | undefined): void {
    if (!e) return;
    if (e.kind === AstKind.Binary) {
      const b = e as BinaryExpr;
      const op = String(b.op);
      if (this.marking && COMPARE_OPS.has(op)) {
        for (const [c, other] of [[b.right, b.left], [b.left, b.right]]) {
          if (c.kind === AstKind.Const && this.kindOf(other) === "untagged") {
            this.raw.add(c as ConstExpr);
          }
        }
      }
      if (!COMPARE_OPS.has(op)) {
        // A pending constant feeding arithmetic is a machine integer: an XOR
        // key, mask or step, never a Smi literal.
        for (const side of [b.left, b.right]) {
          if (side.kind !== AstKind.VarRef) continue;
          const c = this.pending.get((side as VarRefExpr).name);
          if (c && this.marking) {
            this.raw.add(c);
            if (BITWISE_OPS.has(op)) this.bitwise.add(c);
          }
        }
      }
    }
    if (e.kind === AstKind.VarRef) {
      this.pending.delete((e as VarRefExpr).name);
      return;
    }
    for (const child of children(e)) this.visitExpr(child);
  }

  private define(name: string, value: ExprNode | undefined): void {
    if (value && value.kind === AstKind.Const) {
      this.env.set(name, "unknown");
      this.pending.set(name, value as ConstExpr);
      return;
    }
    const kind = value ? this.kindOf(value) : "unknown";
    this.pending.delete(name);
    this.env.set(name, kind);
    if (!this.marking) {
      if (!this.defs.has(name)) this.defs.set(name, new Set());
      this.defs.get(name)!.add(kind);
    }
  }

  private walk(node: AstNode | undefined): void {
    if (!node) return;
    switch (node.kind) {
      case AstKind.Block:
        this.walkBlock(node as BlockNode);
        return;
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        this.visitExpr(n.value);
        if (n.target.kind === AstKind.VarRef) {
          this.define((n.target as VarRefExpr).name, n.value as ExprNode);
        } else {
          this.visitExpr(n.target);
        }
        return;
      }
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        this.visitExpr(n.initializer);
        this.define(n.name, n.initializer as ExprNode | undefined);
        return;
      }
      case AstKind.If: {
        const n = node as IfNode;
        this.visitExpr(n.condition);
        this.walkBlock(n.thenBlock);
        if (n.elseBlock) this.walkBlock(n.elseBlock);
        return;
      }
      case AstKind.Loop: {
        const n = node as LoopNode;
        this.walk(n.init);
        this.visitExpr(n.condition);
        this.walkBlock(n.body);
        this.walk(n.iter);
        this.visitExpr(n.condition);
        return;
      }
      case AstKind.Switch: {
        const n = node as SwitchNode;
        this.visitExpr(n.expr);
        for (const c of n.cases) this.walkBlock(c.body);
        return;
      }
      default:
        for (const child of children(node)) this.visitExpr(child);
    }
  }

  private walkBlock(block: BlockNode): void {
    for (const stmt of block.statements) this.walk(stmt);
  }
}

function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const value of Object.values(node)) {
    if (value instanceof AstNode) out.push(value);
    else if (Array.isArray(value)) {
      for (const v of value) if (v instanceof AstNode) out.push(v);
    }
  }
  return out;
}

/** Integer constants in `fn` that are machine integers rather than Smis. */
export function rawIntegerConstants(fn: FunctionNode): Set<ConstExpr> {
  return new SmiAnalysis().run(fn);
}

/** Raw constants plus the subset used as bitwise keys or masks. */
export function analyzeDartConstants(
  fn: FunctionNode,
): { raw: Set<ConstExpr>; bitwise: Set<ConstExpr> } {
  const analysis = new SmiAnalysis();
  analysis.run(fn);
  return { raw: analysis.raw, bitwise: analysis.bitwise };
}
