import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  type FunctionNode,
  LoopNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  rewriteExpressions,
  someAst,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRFunction,
  type IRInstruction,
  type IRVariableFact,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { isAutoNamedSlot } from "./AstFixup.ts";

function name(n?: AstNode) {
  return n instanceof VarRefExpr ? n.name : undefined;
}

// Clang can address a buffer relative to sp and the very next slot
// relative to fp. Put both on the same axis when the prologue sets fp.
function stackOffsets(
  locals: IRVariableFact[],
  entry: IRInstruction[],
  arch: ArchModel,
): Map<string, number> {
  let frame: number | undefined;
  for (const { expr } of entry) {
    if (
      !(expr instanceof AssignExpression &&
        expr.dst instanceof RegisterExpression)
    ) continue;
    if (arch.isStackPointer(expr.dst.register.name)) frame = undefined;
    if (!arch.isFramePointer(expr.dst.register.name)) continue;
    const src = expr.src;
    frame = src instanceof BinaryOpExpression && src.op === "+" &&
        src.left instanceof RegisterExpression &&
        arch.isStackPointer(src.left.register.name) &&
        src.right instanceof ConstantExpression
      ? Number(src.right.constant.value)
      : undefined;
  }
  const offsets = new Map<string, number>();
  for (const { name, storage } of locals) {
    if (storage.kind !== "stack") continue;
    const base = storage.baseRole === "stack" ? 0 : frame;
    if (base !== undefined) offsets.set(name, base + storage.offset);
  }
  return offsets;
}

/** Recover a character array only when fgets' limit agrees with the frame
 * layout. The slot itself may only be addressed or written as a byte. */
export function recoverInputBuffers(
  stmts: AstNode[],
  fn: IRFunction,
  insts: IRInstruction[],
  arch: ArchModel,
): Map<string, string> | undefined {
  const sizes = new Map<string, number>();
  walkAst(stmts, (node) => {
    if (
      !(node instanceof CallExpr) || node.callee || node.receiver ||
      node.func !== "fgets" || node.args.length !== 3
    ) return;
    const [arg, limit] = node.args;
    if (
      !(arg instanceof UnaryExpr) || arg.op !== "&" ||
      !(arg.operand instanceof VarRefExpr)
    ) return;
    const size = limit instanceof ConstExpr && typeof limit.value === "number"
      ? limit.value
      : 0;
    const slot = arg.operand.name;
    sizes.set(slot, sizes.has(slot) && sizes.get(slot) !== size ? 0 : size);
  });
  if (!sizes.size) return;
  const offsets = stackOffsets(
    fn.localVarFacts ?? [],
    fn.basicBlocks.get(fn.addr)?.instructions ?? [],
    arch,
  );
  const positions = [...offsets.values()].sort((a, b) => a - b);
  const arrays = new Set<string>();
  for (const [slot, size] of sizes) {
    const start = offsets.get(slot);
    if (
      start === undefined || !Number.isSafeInteger(size) || size <= 1 ||
      size > 0x100000 || positions.find((o) => o > start) !== start + size
    ) continue;
    const decl = stmts.find((n) =>
      n instanceof VariableDeclNode && n.name === slot
    );
    if (
      !(decl instanceof VariableDeclNode) || decl.initializer ||
      decl.typeDesc.isArray ||
      !(decl.weakType || decl.typeDesc.name === "char" ||
        decl.typeDesc.name === "char *")
    ) continue;
    let valid = true;
    walkAst(stmts, (n, parent, key) => {
      if (
        name(n) !== slot || parent instanceof UnaryExpr && parent.op === "&"
      ) return;
      if (parent instanceof AssignmentNode && key === "target") {
        const expr = insts.find((i) => i.addr === parent.addrRange[0])?.expr;
        if (
          expr instanceof AssignExpression &&
          expr.dst instanceof MemoryExpression &&
          expr.dst.integer?.bits === 8
        ) return;
      }
      valid = false;
    });
    if (!valid) continue;
    arrays.add(slot);
    const byte = new TypeInfo("char", 8);
    const type = new TypeInfo(
      "char[" + size + "]",
      size * 8,
      false,
      true,
      size,
      byte,
    );
    decl.typeDesc = decl.typeInfo = type;
    decl.weakType = false;
    for (const stmt of stmts) {
      rewriteExpressions(stmt, (n, parent, key) => {
        if (
          n instanceof UnaryExpr && n.op === "&" && name(n.operand) === slot
        ) {
          return new VarRefExpr(n.addrRange, slot, type);
        }
        if (
          name(n) === slot && parent instanceof AssignmentNode &&
          key === "target"
        ) {
          return new ArrayAccessExpr(
            n.addrRange,
            new VarRefExpr(n.addrRange, slot, type),
            new ConstExpr(n.addrRange, 0),
            byte,
          );
        }
        return n;
      });
    }
  }
  if (!arrays.size) return;
  const pointers = recoverBufferPointers(stmts, arrays, arch);
  if (pointers.size) foldBufferIndex(stmts, pointers, arch);

  // Only suggest names for unambiguous synthetic storage.
  const names = new Map<string, string>();
  const [buffer] = arrays, [input] = pointers;
  if (
    arrays.size === 1 && (arch.isRegister(buffer) || isAutoNamedSlot(buffer))
  ) {
    names.set(buffer, "buf");
  }
  if (pointers.size === 1 && arch.isCalleeSavedRegister(input)) {
    names.set(input, "input");
  }
  return names;
}

/** Apply names after register aliases have been merged and declared. */
export function nameInputBuffers(
  fn: FunctionNode,
  names: ReadonlyMap<string, string>,
) {
  const taken = new Set(fn.signature.parameters.map((p) => p.name));
  walkAst(fn.body, (n) => {
    if (n instanceof VariableDeclNode || n instanceof VarRefExpr) {
      taken.add(n.name);
    }
    if (n instanceof CallExpr) taken.add(n.func.replace(/^.*\./, ""));
  });
  walkAst(fn.body, (n) => {
    if (!(n instanceof VariableDeclNode || n instanceof VarRefExpr)) return;
    const label = names.get(n.name);
    if (label && !taken.has(label)) {
      n.name = label;
      // The pointer is a distinct local. An assignment of an array to
      // this local decays to a pointer, not a second array declaration.
      if (n instanceof VariableDeclNode) n.weakType = false;
    }
  });
}

// A register shared by several paths can have pointer storage if every
// definition supplies the same element type, e.g. a buffer or argv[i].
function recoverBufferPointers(
  stmts: AstNode[],
  arrays: Set<string>,
  arch: ArchModel,
) {
  const writes = new Map<string, AssignmentNode[]>();
  const pointers = new Set<string>();
  walkAst(stmts, (n) => {
    if (!(n instanceof AssignmentNode && n.target instanceof VarRefExpr)) {
      return;
    }
    const reg = n.target.name;
    if (!arch.isRegister(reg)) return;
    const key = arch.canonicalRegister(reg) ?? reg;
    if (!writes.has(key)) writes.set(key, []);
    writes.get(key)!.push(n);
    if (n.value instanceof VarRefExpr && arrays.has(n.value.name)) {
      pointers.add(reg);
    }
  });
  const byte = new TypeInfo("char", 8);
  const type = new TypeInfo(
    "char *",
    arch.stackSlotSize() * 8,
    true,
    false,
    undefined,
    byte,
  );
  for (const reg of pointers) {
    const defs = writes.get(arch.canonicalRegister(reg) ?? reg)!;
    if (
      arch.registerBitWidth(reg) !== type.size ||
      someAst(
        stmts,
        (n) =>
          n instanceof VarRefExpr && n.name !== reg &&
            arch.sameRegister(n.name, reg) ||
          n instanceof CallExpr && n.func === reg ||
          n instanceof VariableDeclNode && n.name === reg,
      ) ||
      defs.some(({ target, value }) =>
        name(target) !== reg ||
        !(value instanceof VarRefExpr && arrays.has(value.name) ||
          value instanceof ArrayAccessExpr &&
            value.array.typeInfo?.underlyingType?.name === type.name)
      )
    ) {
      pointers.delete(reg);
      continue;
    }
    for (const def of defs) def.target.typeInfo = type;
  }
  return pointers;
}

function foldBufferIndex(
  stmts: AstNode[],
  pointers: Set<string>,
  arch: ArchModel,
) {
  if (
    someAst(stmts, (n) =>
      n.kind === AstKind.Goto || n.kind === AstKind.Label ||
      n instanceof LoopNode ||
      n.kind === AstKind.Try || n.kind === AstKind.Switch)
  ) return;

  // Fold an adjacent single-use call result into a byte subscript. A constant
  // RHS leaves no other evaluation to reorder with the call.
  const reads = variableReads(stmts);
  forEachStatementList(stmts, (list) => {
    for (let i = 1; i < list.length; i++) {
      const def = list[i - 1], store = list[i];
      if (
        !(def instanceof AssignmentNode && def.value instanceof CallExpr &&
          def.target instanceof VarRefExpr &&
          arch.isReturnRegister(def.target.name) &&
          store instanceof AssignmentNode && store.target instanceof MemExpr &&
          store.value instanceof ConstExpr && !store.target.hardwareRegister &&
          (store.target.integer?.bits ?? store.target.typeInfo?.size) === 8 &&
          store.target.expr instanceof BinaryExpr &&
          store.target.expr.op === "+")
      ) continue;
      const { left, right } = store.target.expr;
      const [index, base] = name(left) === def.target.name
        ? [left, right]
        : [right, left];
      if (
        !(index instanceof VarRefExpr && index.name === def.target.name &&
          base instanceof VarRefExpr && pointers.has(base.name) &&
          !arch.sameRegister(index.name, base.name)) ||
        reads.slice(reads.indexOf(index) + 1).some((r) =>
          arch.sameRegister(r.name, index.name)
        )
      ) continue;
      store.target = new ArrayAccessExpr(
        store.target.addrRange,
        base,
        def.value,
        new TypeInfo("char", 8),
      );
      list.splice(i - 1, 1);
      i--;
    }
  });
}
