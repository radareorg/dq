// src/structurer/StackSlot.ts
// Typed identity for stack/frame slots used by local variable recovery.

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
  storeFromOperands,
} from "../ir/IR.ts";
import { mayAlias, sameStorage, storageBitWidth } from "../ir/Storage.ts";
import {
  ArchModel,
  canonicalFrameBase,
  isFrameBaseName,
  isStackBase,
} from "../arch/ArchUtils.ts";

export type StackSlotBaseRole = "stack" | "frame";

export type StackSlotProvenance =
  | "r2-local"
  | "r2-arg"
  | "memory-store";

export interface StackSlotId {
  base: string;
  baseRole: StackSlotBaseRole;
  offset: number;
  width?: number;
}

export interface StackSlotFact {
  id: StackSlotId;
  sourceName?: string;
  provenance: StackSlotProvenance;
}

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
      instructionHasStateBarrier(inst)
    ) return;
    const effects = instructionExprs(inst);
    if (!effects.length) {
      const store = storeFromOperands(inst);
      return store ? [store] : [];
    }
    for (const e of effects) {
      if (
        e instanceof ConditionalEffectExpression ||
        (e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
          this.arch.isStackPointer(e.dst.register.name))
      ) return;
    }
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

export class StackSlotNameMap extends Map<string, string> {
  constructor(readonly arch?: ArchModel) {
    super();
  }
  setSlot(slot: StackSlotId, name: string): this {
    this.set(stackSlotKey(slot), name);
    return this;
  }

  setFact(fact: StackSlotFact, name = fact.sourceName): this {
    if (name) this.setSlot(fact.id, name);
    return this;
  }

  getSlot(slot: StackSlotId): string | undefined {
    return this.get(stackSlotKey(slot));
  }

  hasSlot(slot: StackSlotId): boolean {
    return this.has(stackSlotKey(slot));
  }

  setMemoryRef(ref: IRMemoryRef, name: string): boolean {
    const slot = stackSlotFromMemoryRef(ref, this.arch);
    if (!slot) return false;
    this.setSlot(slot, name);
    return true;
  }

  getMemoryRef(ref: IRMemoryRef): string | undefined {
    const slot = stackSlotFromMemoryRef(ref, this.arch);
    return slot ? this.getSlot(slot) : undefined;
  }

  renameValue(oldName: string, newName: string): void {
    for (const [key, value] of Array.from(this.entries())) {
      if (value === oldName) this.set(key, newName);
    }
  }
}

export function stackSlotFactFromRef(
  ref: { base?: string; offset?: number; type?: { size?: number } } | undefined,
  provenance: StackSlotProvenance,
  sourceName?: string,
  arch?: ArchModel,
): StackSlotFact | undefined {
  if (!ref?.base || typeof ref.offset !== "number") return undefined;
  const id = stackSlotFromBaseOffset(
    ref.base,
    ref.offset,
    ref.type?.size,
    arch,
  );
  return id ? { id, sourceName, provenance } : undefined;
}

export function stackSlotFromMemoryRef(
  ref: IRMemoryRef,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (!hasFixedBaseOffset(ref)) return undefined;
  return stackSlotFromBaseOffset(ref.base.name, ref.offset, ref.size, arch);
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

export function stackSlotFromBaseOffset(
  base: string,
  offset: number,
  width?: number,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (!(arch ? arch.isStackBase(base) : isStackBase(base))) return undefined;
  const canonicalBase = canonicalStackBase(base);
  return {
    base: canonicalBase,
    baseRole: arch
      ? (arch.isFramePointer(base) ? "frame" : "stack")
      : stackSlotBaseRole(canonicalBase),
    offset,
    width,
  };
}

export function stackSlotKey(slot: StackSlotId): string {
  return `${slot.baseRole}:${slot.base}:${slot.offset}`;
}

export function parseStackSlotKey(key: string): StackSlotId | undefined {
  const parts = key.split(":");
  if (parts.length !== 3) return undefined;
  const [baseRole, base, offsetText] = parts;
  if (baseRole !== "stack" && baseRole !== "frame") return undefined;
  const offset = Number(offsetText);
  if (!Number.isFinite(offset)) return undefined;
  return { base, baseRole, offset };
}

function canonicalStackBase(base: string): string {
  return canonicalFrameBase(base);
}

function stackSlotBaseRole(base: string): StackSlotBaseRole {
  return isFrameBaseName(base) ? "frame" : "stack";
}
