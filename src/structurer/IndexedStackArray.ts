import type { ArchModel } from "../arch/ArchUtils.ts";
import { countAst, rewriteExpressions, walkAst } from "../ast/AstTraversal.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  LoopNode,
  LoopType,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";

function literal(n?: AstNode) {
  return n instanceof ConstExpr ? Number(n.value) : NaN;
}
function indexOf(n: ExprNode): ExprNode {
  while (
    (n instanceof CastExpr && [32, 64].includes(n.toType.size)) ||
    (n instanceof BinaryExpr && n.op === "signext" && literal(n.right) === 32)
  ) {
    n = n instanceof CastExpr ? n.expr : n.left;
  }
  return n;
}

// Bind a loop limit only to uses inside a simple zero-based induction.
function bounds(stmts: AstNode[]) {
  const limits = new Map<VarRefExpr, number>();
  for (const [i, s] of stmts.entries()) {
    const init = stmts[i - 1];
    if (
      !(s instanceof LoopNode) || s.loopType !== LoopType.While ||
      !(s.condition instanceof BinaryExpr) || s.condition.op !== "<" ||
      !(init instanceof VariableDeclNode) || literal(init.initializer) !== 0
    ) continue;
    const counter = (x?: AstNode) =>
      x instanceof VarRefExpr && x.name === init.name;
    const body = s.body.statements, last = body.at(-1);
    if (
      !counter(s.condition.left) || !(last instanceof AssignmentNode) ||
      !counter(last.target)
    ) continue;
    const step = last.value instanceof CastExpr ? last.value.expr : last.value;
    if (
      !(step instanceof BinaryExpr) || step.op !== "+" || !counter(step.left) ||
      literal(step.right) !== 1 ||
      countAst(
          body,
          (n) => n instanceof AssignmentNode && counter(n.target),
        ) !== 1 ||
      countAst(
        stmts,
        (n) => n instanceof UnaryExpr && n.op === "&" && counter(n.operand),
      )
    ) continue;
    const bound = literal(s.condition.right);
    walkAst(body, (n) => {
      if (n instanceof VarRefExpr && counter(n)) limits.set(n, bound);
    });
  }
  return limits;
}

// A masked subscript and a counted traversal (or a full set of fixed
// initializers) must agree on one contiguous region of the frame.
export function recoverIndexedStackArray(
  fn: FunctionNode,
  ir: IRFunction,
  arch: Pick<ArchModel, "isStackPointer">,
) {
  const slots = ir.localVarFacts.flatMap(({ name, storage: s, kind }) =>
    s.kind === "stack" && kind === "local" ? [{ name, ...s }] : []
  );
  if (!slots.length) return;
  const stmts = fn.body.statements;
  const uses = new Map<MemExpr, ExprNode>();
  const bases = new Set<AstNode>();
  let slot: typeof slots[number] | undefined;
  let conflict = false;
  walkAst(stmts, (n) => {
    if (!(n instanceof MemExpr) || n.typeInfo?.name !== "uint32_t") return;
    let sum = n.expr;
    let offset = 0;
    if (
      sum instanceof BinaryExpr && sum.op === "+" &&
      sum.right instanceof ConstExpr
    ) {
      offset = literal(sum.right);
      sum = sum.left;
    }
    if (
      !(sum instanceof BinaryExpr) || sum.op !== "+" ||
      !(sum.right instanceof BinaryExpr) || sum.right.op !== "*" ||
      literal(sum.right.right) !== 4
    ) return;
    const base = sum.left;
    const match = base instanceof VarRefExpr
      ? slots.find((s) => s.base === base.name && s.offset === offset)
      : base instanceof UnaryExpr && base.op === "&" && !offset &&
          base.operand instanceof VarRefExpr
      ? slots.find((s) => s.name === String(base.operand))
      : undefined;
    if (!match) return;
    if (n.hardwareRegister || n.symbol) conflict = true;
    if (slot && slot !== match) conflict = true;
    slot = match;
    bases.add(base);
    uses.set(n, indexOf(sum.right.left));
  });
  if (!slot || conflict) return;
  const { offset, base, name } = slot;
  const limits = bounds(stmts);
  let length = 0, masked = false, loop = false;
  for (const index of uses.values()) {
    const mask = index instanceof BinaryExpr && index.op === "&"
      ? literal(index.right)
      : NaN;
    const limit = index instanceof VarRefExpr ? limits.get(index) : mask + 1;
    if (
      !limit || !Number.isInteger(limit) || limit < 2 || limit > 256 ||
      (length && length !== limit)
    ) return;
    length = limit;
    if (index instanceof VarRefExpr) loop = true;
    else masked = true;
  }
  if (!masked) return;
  const end = offset + length * 4;
  if (
    offset < 0 && end > 0 ||
    offset >= 0 && !slots.some((s) => s.base === base && s.offset >= end)
  ) return;
  if (fn.signature.parameters.some((p) => p.name === name)) return;
  const byAddress = [...bases].every((b) => b instanceof UnaryExpr);
  const members = new Map<string, number>();
  for (const s of slots) {
    if (
      s.base !== base || s.offset >= end ||
      s.offset + (s.width ?? 0) / 8 <= offset
    ) continue;
    const index = (s.offset - offset) / 4;
    if (
      !Number.isInteger(index) || index < 0 ||
      members.has(s.name) || [...members.values()].includes(index) ||
      (s.width !== 32 && !(byAddress && s.name === name && s.width === 64))
    ) return;
    members.set(s.name, index);
  }
  const initialized = new Set<number>();
  let frame: VariableDeclNode | undefined;
  walkAst(stmts, (n, parent) => {
    if (n instanceof VariableDeclNode && n.name === base) {
      if (
        n.weakType && n.initializer instanceof VarRefExpr &&
        arch.isStackPointer(n.initializer.name)
      ) frame = n;
      else conflict = true;
    }
    if (
      n instanceof MemExpr && uses.has(n) && !loop &&
      initialized.size !== length
    ) conflict = true;
    if (n instanceof VariableDeclNode && members.has(n.name)) {
      if (
        !n.weakType || !stmts.includes(n) || n.typeInfo.isArray ||
        n.typeInfo.isPointer
      ) conflict = true;
      if (n.initializer) initialized.add(members.get(n.name)!);
    }
    if (!(n instanceof VarRefExpr) || bases.has(n)) return;
    if (n.name === base) conflict = true;
    if (!members.has(n.name)) return;
    if (parent instanceof UnaryExpr && bases.has(parent)) return;
    if (
      !initialized.has(members.get(n.name)!) ||
      (parent instanceof UnaryExpr && parent.op === "&")
    ) conflict = true;
  });
  if (conflict || (!loop && initialized.size !== length)) return;
  const element = TypeInfo.integer(32, false),
    array = TypeInfo.array(element, length);
  const access = (n: AstNode, index: ExprNode) =>
    new ArrayAccessExpr(
      n.addrRange,
      new VarRefExpr(n.addrRange, name, array),
      index,
      element,
    );
  const fixed = (n: AstNode, key: string) =>
    access(n, new ConstExpr(n.addrRange, members.get(key)!));
  rewriteExpressions(fn.body, (n) => {
    if (n instanceof MemExpr && uses.has(n)) return access(n, uses.get(n)!);
    if (
      n instanceof VarRefExpr && n.typeInfo !== array && members.has(n.name)
    ) return fixed(n, n.name);
    return n;
  });
  fn.body.statements = [
    new VariableDeclNode(fn.body.addrRange, name, array),
    ...stmts.flatMap((s): AstNode[] => {
      if (s === frame) return [];
      if (!(s instanceof VariableDeclNode) || !members.has(s.name)) return [s];
      return s.initializer
        ? [new AssignmentNode(s.addrRange, fixed(s, s.name), s.initializer)]
        : [];
    }),
  ];
}
