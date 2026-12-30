import type { ArchModel } from "../arch/ArchUtils.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  type IRExpression,
  type IRFunction,
  type IRInstruction,
  type IRMemoryRef,
  IRRegister,
  memoryBitWidth,
  MemoryExpression,
  RegisterExpression,
  someRegisterWrite,
  walkIRExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// An AArch32 word assignment already truncates to 32 bits.
function word(expr: IRExpression) {
  if (
    expr instanceof BinaryOpExpression && expr.op === BinaryOperator.And &&
    expr.left instanceof ConstantExpression &&
    Number(expr.left.constant.value) === 0xffffffff
  ) return expr.right;
  return expr;
}

// Thumb often uses a saved register as a second name for the allocated SP.
// Do not change the register profile: it may be a general-purpose register
// in the next function. Confirm the slot at each instruction against afvxj.
export function recoverArmStackAlias(fn: IRFunction, arch: ArchModel) {
  const entry = fn.entryBlock;
  if (
    !arch.arm.literalPool || !entry || entry.predecessors.size ||
    !fn.localVarFacts.length || fn.exceptionHandlers.length
  ) return;
  for (const setup of entry.instructions) {
    if (
      setup.isCall() || setup.isJump() || setup.isReturn() ||
      setup.unlifted?.length
    ) return;
    const def = setup.expr;
    if (
      instructionExprs(setup).length !== 1 ||
      !(def instanceof AssignExpression) ||
      !(def.dst instanceof RegisterExpression) || def.dst.register.size !== 32
    ) continue;
    const frame = def.dst.register.name;
    if (!arch.isCalleeSavedRegister(frame)) continue;
    const src = word(def.src);
    const adjustment = constantAdjustment(src);
    const base = adjustment?.base ?? src;
    if (
      !(base instanceof RegisterExpression) || base.register.size !== 32 ||
      !arch.isStackPointer(base.register.name) ||
      adjustment && adjustment.offset === undefined
    ) continue;
    const sp = base.register.name;
    const slots = new Map<string, { offset: number; width: number }>();
    for (const { kind, storage, name, confidence } of fn.localVarFacts) {
      if (
        kind === "local" && confidence === "high" && storage.kind === "stack" &&
        storage.width && arch.sameRegister(storage.base, sp)
      ) {
        slots.set(name, { offset: storage.offset, width: storage.width });
      }
    }
    // The frame may skip an outgoing argument area below the locals.
    // afvj offsets are relative to the allocated SP, not the frame.
    const delta = adjustment?.offset ?? 0;
    const refs = new Map<IRMemoryRef, number>();
    // A clobber on any path reaching another block invalidates the alias.
    // In a terminal epilogue, stop as soon as the restore begins.
    for (const block of fn.basicBlocks.values()) {
      if (block !== entry && !block.predecessors.size) return;
      const start = block === entry ? block.instructions.indexOf(setup) + 1 : 0;
      for (const inst of block.instructions.slice(start)) {
        if (
          inst.unlifted?.length || instructionHasStateBarrier(inst) ||
          inst.isCall() && !arch.isPreservedByCall(inst, frame) ||
          someRegisterWrite(
            inst,
            (r) => arch.sameRegister(r, frame) || arch.sameRegister(r, sp),
          )
        ) {
          if (block.successors.size) return;
          break;
        }
        const access = inst.variableAccess, expr = inst.expr;
        if (
          !access || !(expr instanceof AssignExpression) ||
          instructionExprs(inst).length !== 1
        ) continue;
        const store = expr.dst instanceof MemoryExpression;
        // Narrow loads often sit below a mask or sign extension. Change
        // only the proven address, preserving the original extension.
        const accesses: IRMemoryRef[] = [];
        walkIRExpression(store ? expr.dst : expr.src, {
          visitExpression(n) {
            if (n instanceof MemoryExpression) accesses.push(n.memref);
          },
        });
        if (accesses.length !== 1) continue;
        const [ref] = accesses;
        if (
          !hasFixedBaseOffset(ref) || ref.hardwareRegister ||
          ref.base.name !== frame
        ) continue;
        const names = store ? access.writes : access.reads;
        const slot = names.length === 1 && slots.get(names[0]);
        if (
          slot && Number.isSafeInteger(slot.offset) &&
          slot.offset === ref.offset + delta &&
          slot.width === memoryBitWidth(ref)
        ) refs.set(ref, slot.offset);
      }
    }
    for (const [ref, offset] of refs) {
      ref.base = new IRRegister(sp, 32);
      ref.offset = offset;
    }
    return;
  }
}

// A register save before allocating the locals uses a different SP.
// Keep it as a raw stack store so the prologue filter can handle it.
export function beforeArmAllocation(
  arch: ArchModel,
  ops: readonly IRInstruction[],
  at: IRInstruction | undefined,
  ref: IRMemoryRef,
): boolean {
  if (
    !arch.arm.literalPool || !at || at !== ops[0] || at.mnemonic !== "push" ||
    !hasFixedBaseOffset(ref) || !arch.isStackPointer(ref.base.name) ||
    ref.offset < 0
  ) return false;
  const next = ops[1];
  if (!next || at.endAddr !== next.addr || next.unlifted?.length) return false;
  const allocation = next.expr;
  if (
    !(allocation instanceof AssignExpression) ||
    !(allocation.dst instanceof RegisterExpression) ||
    allocation.dst.register.name !== ref.base.name
  ) return false;
  const change = constantAdjustment(word(allocation.src));
  if (
    !(change?.base instanceof RegisterExpression) ||
    change.base.register.name !== ref.base.name ||
    change.offset === undefined || change.offset >= 0
  ) return false;
  // A larger PUSH can also overlap the numerical displacements beyond
  // the local allocation. Its stores are relative to the intermediate SP.
  if (ref.offset < -change.offset) return true;
  const adjust = instructionExprs(at)[0];
  if (
    !(adjust instanceof AssignExpression) ||
    !(adjust.dst instanceof RegisterExpression) ||
    adjust.dst.register.name !== ref.base.name
  ) return false;
  const saved = constantAdjustment(word(adjust.src));
  return saved?.base instanceof RegisterExpression &&
    saved.base.register.name === ref.base.name &&
    saved.offset !== undefined && ref.offset < -saved.offset;
}
