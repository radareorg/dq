import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { entryFrame } from "./StackSlot.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  type FunctionNode,
  LabelNode,
  LoopNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  isStateBarrier,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  variableReads,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  type IRFunction,
  type IRInstruction,
  type IRVariableFact,
  MemoryExpression,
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
  const layout = entryFrame(entry, arch);
  const frame = layout?.fp === undefined ? undefined : layout.fp - layout.sp;
  const offsets = new Map<string, number>();
  for (const { name, storage } of locals) {
    if (storage.kind !== "stack") continue;
    const base = storage.baseRole === "stack" ? 0 : frame;
    if (base !== undefined) offsets.set(name, base + storage.offset);
  }
  return offsets;
}

/** Recover a character array only when the I/O limit agrees with the frame
 * layout. The slot itself may only be addressed or written as a byte. */
export function recoverInputBuffers(
  stmts: AstNode[],
  fn: IRFunction,
  insts: IRInstruction[],
  arch: ArchModel,
): Map<string, string> | undefined {
  const sizes = new Map<string, number>();
  const formatted = new Set<string>();
  walkAst(stmts, (node) => {
    if (
      !(node instanceof CallExpr) || node.callee || node.receiver ||
      !(node.func === "fgets" && node.args.length === 3 ||
        node.func === "snprintf" && node.args.length >= 3 ||
        node.func === "vsnprintf" && node.args.length === 4)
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
    if (node.func !== "fgets") formatted.add(slot);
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
      size > 0x100000
    ) continue;
    const end = positions.find((o) => o > start);
    // A 16-byte aligned formatting buffer may end one word before
    // the stack protector. Keep padding outside the array.
    if (
      end !== start + size &&
      !(formatted.has(slot) && start % 16 === 0 && size % 16 === 0 &&
        end === start + size + arch.stackSlotSize() &&
        end === offsets.get("canary"))
    ) continue;
    const decl = stmts.find((n) =>
      n instanceof VariableDeclNode && n.name === slot
    );
    if (
      !(decl instanceof VariableDeclNode) || decl.initializer ||
      decl.typeInfo.isArray ||
      !(decl.weakType || decl.typeInfo.name === "char" ||
        decl.typeInfo.name === "char *")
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
    const type = TypeInfo.array(byte, size);
    decl.typeInfo = type;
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
export function nameNativeLocals(
  fn: FunctionNode,
  buffers: ReadonlyMap<string, string> = new Map(),
  r2?: Pick<Radare2Interface, "getFunctionType">,
  native?: {
    arch: ArchModel;
    calls: ReadonlyMap<number, IRInstruction>;
    cpp?: boolean;
  },
) {
  const names = new Map(buffers);
  const declared = new Set<string>();
  const taken = new Set(fn.signature.parameters.map((p) => p.name));
  const parameters = new Set(taken);
  const escaped = new Set<string>();
  let hasPointerCopy = false;
  walkAst(fn.body, (n) => {
    if (
      native && n instanceof UnaryExpr && n.op === "&" &&
      n.operand instanceof VarRefExpr
    ) {
      for (const view of native.arch.registerViews(n.operand.name)) {
        escaped.add(view);
      }
    }
    if (n instanceof VariableDeclNode || n instanceof VarRefExpr) {
      taken.add(n.name);
    }
    if (n instanceof VariableDeclNode) {
      if (parameters.has(n.name) || declared.has(n.name)) names.set(n.name, "");
      declared.add(n.name);
    }
    if (
      native && n instanceof AssignmentNode && n.value instanceof VarRefExpr &&
      n.value.typeInfo?.isPointer
    ) hasPointerCopy = true;
    if (!(n instanceof CallExpr)) return;
    taken.add(n.func.replace(/^.*\./, ""));
    n.args.forEach((arg, i) => {
      if (
        !(arg instanceof UnaryExpr && arg.op === "&" &&
          arg.operand instanceof VarRefExpr)
      ) return;
      const slot = arg.operand.name;
      if (
        !isAutoNamedSlot(slot) || buffers.has(slot) || names.get(slot) === ""
      ) return;
      const sig =
        n.callee || n.callKind === "pure-intrinsic" || n.callKind === "syscall"
          ? undefined
          : r2?.getFunctionType?.(n.func);
      const param = sig?.args?.[i];
      const role =
        !sig?.reflowInferredSignature && typeof param?.type === "string" &&
          param.type.includes("*") && param.name &&
          /^[a-zA-Z]\w*$/.test(param.name) &&
          !/^arg_?\d+$/.test(param.name)
          ? "local_" + param.name
          : "";
      names.set(slot, !names.has(slot) || names.get(slot) === role ? role : "");
    });
  });
  const used = new Set<string>();
  for (const label of names.values()) {
    if (used.has(label)) taken.add(label);
    used.add(label);
  }
  if (native && hasPointerCopy) {
    const { arch, calls } = native;
    const hoisted: VariableDeclNode[] = [];
    forEachStatementList(fn.body, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (
          !(stmt instanceof AssignmentNode) || stmt.indirectStore ||
          !(stmt.target instanceof VarRefExpr) ||
          !(stmt.value instanceof VarRefExpr) || !stmt.value.typeInfo?.isPointer
        ) continue;
        const reg = stmt.target.name,
          source = stmt.value,
          type = stmt.value.typeInfo;
        const local = "saved_" + source.name;
        if (
          !arch.isCalleeSavedRegister(reg) ||
          arch.registerBitWidth(reg) !== type.size ||
          !/^[a-zA-Z]\w*$/.test(source.name) || escaped.has(reg) ||
          taken.has(local) || used.has(local) ||
          declared.has(source.name) ||
          parameters.has(source.name) || arch.isRegister(source.name)
        ) continue;
        const views = arch.registerViews(reg);
        let reads = 0;
        const stops = (node: AstNode) => {
          if (node instanceof VarRefExpr && node.name === reg) reads++;
          if (node instanceof CallExpr) {
            const call = calls.get(node.addrRange[0]);
            return !call || isStateBarrier(node) ||
              !arch.isPreservedByCall(call, reg) ||
              !!node.machineClobbers || !!node.branchTargets ||
              !!node.returnStorage && views.has(node.returnStorage);
          }
          const write = variableWrite(node);
          return node.kind === AstKind.Label || node.kind === AstKind.Loop ||
            node.kind === AstKind.Switch || node.kind === AstKind.Try ||
            node.kind === AstKind.TupleAssignment ||
            !!write && views.has(write.name);
        };
        let end = i + 1, count = 0;
        for (; end < list.length; end++) {
          const next = list[end];
          if (next.kind === AstKind.Goto || someAst(next, stops)) break;
          // Only complete statements without writes contribute reads.
          count = reads;
        }
        if (count < 2) continue;
        // A nonlocal exit can still consume the machine register. Keep
        // its assignment and give repeated dominated reads a typed local.
        const ref = (read: AstNode) =>
          new VarRefExpr(read.addrRange, local, type);
        for (let j = i + 1; j < end; j++) {
          replaceVariableReads(list[j], reg, ref);
        }
        taken.add(local);
        stmt.value = ref(stmt);
        // A case or jump must not bypass a C++ initializer.
        const range = stmt.addrRange;
        const hoist = native.cpp || i === 0 || list[i - 1] instanceof LabelNode;
        if (hoist) hoisted.push(new VariableDeclNode(range, local, type));
        list.splice(
          i,
          0,
          hoist
            ? new AssignmentNode(range, ref(stmt), source)
            : new VariableDeclNode(range, local, type, source),
        );
      }
    });
    fn.body.statements.unshift(...hoisted);
  }
  if (!names.size) return;
  walkAst(fn.body, (n) => {
    if (!(n instanceof VariableDeclNode || n instanceof VarRefExpr)) return;
    const label = names.get(n.name);
    if (label && declared.has(n.name) && !taken.has(label)) {
      const pointer = buffers.has(n.name);
      n.name = label;
      // The pointer is a distinct local. An assignment of an array to
      // this local decays to a pointer, not a second array declaration.
      if (pointer && n instanceof VariableDeclNode) n.weakType = false;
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
  const type = TypeInfo.pointer(byte, arch.stackSlotSize() * 8, "char *");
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
