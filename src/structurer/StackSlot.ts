// src/structurer/StackSlot.ts
// Typed identity for stack/frame slots used by local variable recovery.

import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryReference,
  RegisterExpression,
  someRegisterWrite,
  storeFromOperands,
} from "../ir/IR.ts";
import {
  type FixedAddress,
  FixedAddresses,
  mayAlias,
  sameStorage,
  storageBitWidth,
} from "../ir/Storage.ts";
import { ArchModel, isStackBase } from "../arch/ArchUtils.ts";
import {
  stackSlotFromBaseOffset,
  stackSlotFromMemoryRef,
  type StackSlotId,
} from "../ir/StackSlotId.ts";
export * from "../ir/StackSlotId.ts";

/** Walk outgoing writes from the call backwards. Each candidate must
 * cover the argument width with no later overlapping write. */
export class OutgoingStackSlots {
  private later: IRMemoryRef[] = [];
  readonly stride: number;

  constructor(private arch: ArchModel, private retain: Set<number>) {
    this.stride = arch.stackSlotSize();
  }

  /** Stop when control or the stack pointer could have changed. */
  effects(inst: IRInstruction): IRExpression[] | undefined {
    if (
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      inst.unlifted?.length ||
      instructionHasStateBarrier(inst) ||
      someRegisterWrite(inst, (name) => this.arch.isStackPointer(name))
    ) return;
    const effects = instructionExprs(inst);
    // Paired stores may have no single IR opcode. Accept only fully
    // lifted stores, leaving writeback and unknown effects as barriers.
    if (
      inst.opcode === IROpcode.Invalid && (effects.length < 2 ||
        effects.some((e) =>
          !(e instanceof AssignExpression && memoryReference(e.dst))
        ))
    ) return;
    if (!effects.length) {
      const store = storeFromOperands(inst);
      return store ? [store] : inst.opType === "store" ? undefined : [];
    }
    if (effects.some((e) => e instanceof ConditionalEffectExpression)) return;
    return effects;
  }

  accept(
    inst: IRInstruction,
    ref: IRMemoryRef,
    base = ref.base,
    argumentBits = this.stride * 8,
  ): boolean {
    // Compare copies of the stack pointer in the same coordinate system.
    if (base !== ref.base) {
      ref = Object.assign(new IRMemoryRef(), ref, { base });
    }
    const overwrite = this.later.find((other) =>
      mayAlias(other, ref, this.arch)
    );
    this.later.push(ref);
    if (ref.offset < 0 || overwrite && sameStorage(overwrite, ref, this.arch)) {
      return false;
    }
    const width = storageBitWidth(ref);
    if (
      overwrite || !hasFixedBaseOffset(ref) || ref.base.temporary ||
      ref.hardwareRegister || inst.opcode === IROpcode.Cmov ||
      ref.offset % this.stride ||
      (width !== this.stride * 8 && width !== argumentBits)
    ) {
      this.retain.add(inst.addr);
      return false;
    }
    return true;
  }
}

/** Host SP slots refer to the allocated frame. A save between two
 * decrements still uses the earlier SP, even at the same displacement. */
export function entryFrame(entry: readonly IRInstruction[], arch: ArchModel) {
  let sp = 0, fp: number | undefined;
  const saves = new Map<IRMemoryRef, number>();
  for (const inst of entry) {
    if (
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      instructionHasStateBarrier(inst)
    ) break;
    for (const effect of instructionExprs(inst)) {
      if (!(effect instanceof AssignExpression)) continue;
      const ref = memoryReference(effect.dst);
      if (
        ref && hasFixedBaseOffset(ref) && arch.isStackPointer(ref.base.name)
      ) saves.set(ref, sp);
      if (!(effect.dst instanceof RegisterExpression)) continue;
      const name = effect.dst.register.name;
      if (!arch.isStackBase(name)) continue;
      const adjust = constantAdjustment(effect.src);
      const base = adjust?.base ?? effect.src;
      const offset = adjust ? adjust.offset : 0;
      if (
        !(base instanceof RegisterExpression) ||
        !arch.isStackPointer(base.register.name) || offset === undefined ||
        !Number.isSafeInteger(sp + offset)
      ) return;
      if (arch.isFramePointer(name)) fp = sp + offset;
      else if (offset < 0) sp += offset;
      else return;
    }
  }
  return { sp, fp, saves };
}

export class StackSlotNameMap extends Map<FixedAddress, string> {
  private addresses = new FixedAddresses();
  /** Instruction-specific identities when SP moves inside a function. */
  readonly stackAddresses = new Map<IRExpression, string>();
  get movingStack() {
    return this.accessNames.size > 0;
  }
  private accessNames = new Map<IRMemoryRef, string>();
  private loads = new Map<number, IRMemoryRef>();
  setAccess(
    addr: number,
    ref: IRMemoryRef,
    name: string,
    mode: "read" | "write" | "address",
  ) {
    this.accessNames.set(ref, name);
    if (mode === "read") this.loads.set(addr, ref);
  }
  constructor(
    readonly arch?: ArchModel,
    readonly frame?: ReturnType<typeof entryFrame>,
  ) {
    super();
  }
  setSlot(slot: StackSlotId, name: string): this {
    return this.set(this.addresses.at(slot.base, slot.offset), name);
  }

  getSlot(slot: StackSlotId): string | undefined {
    return this.get(this.addresses.at(slot.base, slot.offset));
  }

  setMemoryRef(ref: IRMemoryRef, name: string): boolean {
    const slot = stackSlotFromMemoryRef(ref, this.arch);
    if (!slot) return false;
    this.setSlot(slot, name);
    return true;
  }

  getMemoryRef(ref: IRMemoryRef): string | undefined {
    // A snapshot copies the register and records where it was read.
    const at = ref.base?.readAt;
    const load = at !== undefined && this.loads.get(at);
    const source =
      load && hasFixedBaseOffset(ref) && ref.base.name === load.base?.name &&
        ref.offset === load.offset &&
        storageBitWidth(ref) === storageBitWidth(load)
        ? load
        : ref;
    const site = this.accessNames.get(source);
    if (
      site ||
      this.movingStack && ref.base && this.arch?.isStackPointer(ref.base.name)
    ) return site;
    const slot = stackSlotFromMemoryRef(ref, this.arch);
    const saved = this.frame?.saves.get(ref);
    if (slot && this.frame && saved !== undefined) {
      slot.offset += saved - this.frame.sp;
    }
    return slot ? this.getSlot(slot) : undefined;
  }
}

export function stackSlotFromRef(
  ref: import("../r2/RadareInterface.ts").VariableReference | undefined,
  width?: number,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (typeof ref !== "object" || !ref?.base || typeof ref.offset !== "number") {
    return;
  }
  return stackSlotFromBaseOffset(ref.base, ref.offset, width, arch);
}

/** A backward scan cannot use older slots across a possible overwrite.
 * Check every effect because consuming a store removes the whole instruction. */
export function hasDynamicStackStore(
  inst: IRInstruction,
  isStack: (base: IRRegister) => boolean,
): boolean {
  const dynamic = (ref: IRMemoryRef | undefined) =>
    !!ref?.base && !hasFixedBaseOffset(ref) && isStack(ref.base);
  const writes = (effect: IRExpression): boolean => {
    if (effect instanceof ConditionalEffectExpression) {
      return effect.whenTrue.some(writes) || effect.whenFalse.some(writes);
    }
    return effect instanceof AssignExpression &&
      dynamic(memoryReference(effect.dst));
  };
  if (instructionExprs(inst).some(writes)) return true;
  const store = storeFromOperands(inst);
  return !!store && writes(store);
}

export function stackStoreSlotFromInstruction(
  inst: IRInstruction,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (
    hasDynamicStackStore(
      inst,
      (base) => arch ? arch.isStackBase(base.name) : isStackBase(base.name),
    )
  ) return;
  if (inst.expr instanceof AssignExpression) {
    const ref = memoryReference(inst.expr.dst);
    const slot = ref && stackSlotFromMemoryRef(ref, arch);
    if (slot) return slot;
  }

  if (inst.opType !== "store") return undefined;

  return (inst.operands || [])
    .filter((op): op is IRMemoryRef => op instanceof IRMemoryRef)
    .map((op) => stackSlotFromMemoryRef(op, arch))
    .find((slot): slot is StackSlotId => !!slot);
}

// A fixed SP displacement can survive as raw memory when outgoing pushes
// prevent naming the slot. Keep explicit stores whose bytes may be loaded
// again. This is a reason to retain a write, never to substitute its value
// across a change in stack depth. Implicit push/pop effects are separate.
export function retainStackMoves(
  instructions: readonly IRInstruction[],
  arch: ArchModel,
  retained: Set<number>,
) {
  if (!arch.isStackPointer("rsp") && !arch.isStackPointer("esp")) return;
  const rsp = new Set<number>(), esp = new Set<number>();
  for (let i = instructions.length - 1; i >= 0; i--) {
    const inst = instructions[i];
    if (
      !/^(mov|movzx|movsx|movsxd)$/.test(inst.mnemonic ?? "") ||
      inst.operandSource !== "opex" || inst.unlifted?.length ||
      inst.opex?.operands?.length !== 2
    ) continue;
    const [dst, src] = inst.opex.operands;
    const store = dst.type === "mem";
    const m = store ? dst : src;
    if (
      m.type !== "mem" || m.segment || m.index !== undefined ||
      (m.base !== "rsp" && m.base !== "esp") ||
      !arch.isStackPointer(m.base) ||
      m.rw !== (store ? 2 : 1) || !Number.isSafeInteger(m.disp ?? 0)
    ) continue;
    const reads = m.base === "rsp" ? rsp : esp;
    const size = Number(m.size);
    if (![1, 2, 4, 8].includes(size)) continue;
    for (let b = 0; b < size; b++) {
      const offset = (m.disp ?? 0) + b;
      if (!store) reads.add(offset);
      else if (reads.has(offset)) retained.add(inst.addr);
    }
  }
}
