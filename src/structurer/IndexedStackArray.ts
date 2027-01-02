import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  countAst,
  rewriteExpressions,
  someAst,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  type IRFunction,
  memoryBitWidth,
  memoryReference,
  TypeInfo,
  walkIR,
} from "../ir/IR.ts";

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
      !(s.condition instanceof BinaryExpr) || s.condition.floating ||
      s.condition.op !== "<" && s.condition.op !== "<=" ||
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
    // Express both i < n and i <= n - 1 as an exclusive limit. The
    // counter must be able to reach it without wrapping to zero.
    const bound = literal(s.condition.right) +
      (s.condition.op === "<=" ? 1 : 0);
    const view = s.condition.integer;
    const bits = Math.min(
      init.typeInfo.size,
      view?.operandBits ?? view?.bits ?? init.typeInfo.size,
    );
    const signed = init.typeInfo.signed !== false || view?.signed;
    if (
      !Number.isSafeInteger(bound) || bound <= 0 ||
      bound >= 2 ** (bits - (signed ? 1 : 0))
    ) continue;
    walkAst(body, (n) => {
      if (n instanceof VarRefExpr && counter(n)) limits.set(n, bound);
    });
  }
  return limits;
}

// Before dead-store removal, the mask can still live in a register.
// Require a single dominating definition, including overlapping views.
function maskedBounds(stmts: AstNode[], arch: ArchModel) {
  const writes = new Map<string, number>();
  walkAst(stmts, (n) => {
    const write = variableWrite(n);
    if (!write) return;
    for (const name of arch.registerViews(write.name)) {
      writes.set(name, (writes.get(name) ?? 0) + 1);
    }
  });
  const limits = new Map<VarRefExpr, number>(),
    active = new Map<string, number>();
  for (const stmt of stmts) {
    walkAst(stmt, (n) => {
      if (n instanceof VarRefExpr && active.has(n.name)) {
        limits.set(n, active.get(n.name)!);
      }
    });
    const write = variableWrite(stmt);
    if (!write?.value || writes.get(write.name) !== 1) continue;
    const value = indexOf(write.value as ExprNode);
    if (value instanceof BinaryExpr && value.op === "&") {
      active.set(write.name, literal(value.right) + 1);
    }
  }
  return limits;
}

// Slot types can be wider than an individual store. Verify the lifted
// access too, before using that store to prove initialization.
function consistentFrame(
  ir: IRFunction,
  base: string,
  start: number,
  end: number,
) {
  let valid = true;
  walkIR(ir, {
    visitExpression(e) {
      const mem = memoryReference(e instanceof AssignExpression ? e.dst : e);
      if (mem?.base?.name !== base) return;
      if (mem.index && (mem.offset !== start || mem.scale !== 4)) valid = false;
      const bits = memoryBitWidth(mem);
      if (
        mem.offset < end && (!bits || mem.offset + bits / 8 > start) &&
        (bits !== 32 || (mem.offset - start) % 4 !== 0 ||
          mem.hardwareRegister || mem.addressMask !== undefined)
      ) valid = false;
    },
  });
  return valid;
}

// A fixed store initializes a cell only after its RHS has been evaluated.
// Intersect the live arms at a join. An arm ending in return cannot reach it.
function initializedOnAllPaths(
  stmts: AstNode[],
  members: Map<string, number>,
  uses: Map<MemExpr, ExprNode>,
  bases: Set<AstNode>,
  base: string,
  arch: ArchModel,
) {
  let valid = true;
  let frame: AssignmentNode | undefined;
  const declared = new Set<string>();
  const check = (node: AstNode, state: Set<string>) => {
    walkAst(node, (n, parent) => {
      if (
        n instanceof CallExpr || n instanceof MemExpr &&
          (!uses.has(n) || !frame || state.size !== members.size)
      ) valid = false;
      if (!(n instanceof VarRefExpr) || bases.has(n)) return;
      if (
        arch.sameRegister(n.name, base) ||
        /volatile/.test(n.typeInfo?.name ?? "")
      ) valid = false;
      if (
        members.has(n.name) && (!state.has(n.name) ||
          parent instanceof UnaryExpr && parent.op === "&")
      ) valid = false;
    });
  };
  const visit = (
    list: AstNode[],
    state: Set<string>,
  ): Set<string> | undefined => {
    for (const s of list) {
      if (s instanceof IfNode) {
        check(s.condition, state);
        const left = visit(s.thenBlock.statements, new Set(state));
        const right = visit(s.elseBlock?.statements ?? [], state);
        if (!left && !right) {
          if (s !== list.at(-1)) valid = false;
          return;
        }
        state = left && right
          ? new Set([...left].filter((k) => right.has(k)))
          : (left ?? right)!;
      } else if (s instanceof ReturnNode) {
        check(s, state);
        if (s !== list.at(-1)) valid = false;
        return;
      } else if (s instanceof VariableDeclNode) {
        if (arch.sameRegister(s.name, base)) valid = false;
        if (s.initializer) check(s.initializer, state);
        if (members.has(s.name)) {
          if (
            list !== stmts || declared.has(s.name) || !s.weakType ||
            s.typeInfo.size !== 32 ||
            s.typeInfo.isArray || s.typeInfo.isPointer ||
            /volatile/.test(s.typeInfo.name)
          ) valid = false;
          declared.add(s.name);
          if (s.initializer) {
            if (!frame) valid = false;
            state.add(s.name);
          }
        }
      } else if (
        s instanceof AssignmentNode && s.target instanceof VarRefExpr &&
        !s.indirectStore
      ) {
        const name = s.target.name;
        if (name === base) {
          if (
            frame || list !== stmts || !(s.value instanceof VarRefExpr) ||
            !arch.isStackPointer(s.value.name)
          ) valid = false;
          frame = s;
        } else {
          check(s.value, state);
          if (arch.sameRegister(name, base)) valid = false;
          if (members.has(name)) {
            if (
              !frame || !declared.has(name) || s.target.typeInfo?.size !== 32
            ) valid = false;
            state.add(name);
          }
        }
      } else valid = false;
    }
    return state;
  };
  visit(stmts, new Set());
  return valid && frame && declared.size === members.size;
}

// A masked subscript and a counted traversal (or a full set of fixed
// initializers) must agree on one contiguous region of the frame.
export function recoverIndexedStackArray(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
  beforeCleanup?: AstNode[],
) {
  const slots = ir.localVarFacts.flatMap(({ name, storage: s, kind }) =>
    s.kind === "stack" && kind === "local" ? [{ name, ...s }] : []
  );
  if (!slots.length) return;
  const early = !!beforeCleanup;
  const stmts = beforeCleanup ?? fn.body.statements;
  if (
    early &&
    (!someAst(stmts, (n) => n instanceof IfNode) || ir.observableRegisters ||
      ir.exceptionHandlers.length)
  ) return;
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
  const limits = early ? maskedBounds(stmts, arch) : bounds(stmts);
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
    if (!early && index instanceof VarRefExpr) loop = true;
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
  let frame: VariableDeclNode | undefined;
  if (early) {
    if (
      members.size !== length || fn.signature.parameters.some((p) =>
        members.has(p.name)
      ) || !arch.isFramePointer(base) || [...bases].some((b) =>
        !(b instanceof VarRefExpr)
      ) ||
      !consistentFrame(ir, base, offset, end) ||
      !initializedOnAllPaths(stmts, members, uses, bases, base, arch)
    ) return;
  } else {
    const initialized = new Set<number>();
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
  }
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
  rewriteExpressions(new BlockNode(fn.body.addrRange, stmts), (n) => {
    if (n instanceof MemExpr && uses.has(n)) return access(n, uses.get(n)!);
    if (
      n instanceof VarRefExpr && n.typeInfo !== array && members.has(n.name)
    ) return fixed(n, n.name);
    return n;
  });
  const result = [
    new VariableDeclNode(fn.body.addrRange, name, array),
    ...stmts.flatMap((s): AstNode[] => {
      if (s === frame) return [];
      if (!(s instanceof VariableDeclNode) || !members.has(s.name)) return [s];
      return s.initializer
        ? [new AssignmentNode(s.addrRange, fixed(s, s.name), s.initializer)]
        : [];
    }),
  ];
  if (early) stmts.splice(0, stmts.length, ...result);
  else fn.body.statements = result;
}
