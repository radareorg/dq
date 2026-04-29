// src/structurer/StackSlot.ts
// Typed identity for stack/frame slots used by local variable recovery.

import {
  AssignExpression,
  IRInstruction,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
} from "../ir/IR.js";
import { getFrameAliases, isStackBase } from "../arch/ArchUtils.js";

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

const FRAME_BASES = new Set(["fp", "x29", "rbp", "bp"]);

export class StackSlotNameMap extends Map<string, string> {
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
    const slot = stackSlotFromMemoryRef(ref);
    if (!slot) return false;
    this.setSlot(slot, name);
    return true;
  }

  getMemoryRef(ref: IRMemoryRef): string | undefined {
    const slot = stackSlotFromMemoryRef(ref);
    return slot ? this.getSlot(slot) : undefined;
  }

  renameValue(oldName: string, newName: string): void {
    for (const [key, value] of Array.from(this.entries())) {
      if (value === oldName) this.set(key, newName);
    }
  }
}

export function stackSlotFactFromRef(
  ref: { base?: string; offset?: number; type?: { size?: number } },
  provenance: StackSlotProvenance,
  sourceName?: string,
): StackSlotFact | undefined {
  if (!ref.base || typeof ref.offset !== "number") return undefined;
  const id = stackSlotFromBaseOffset(ref.base, ref.offset, ref.type?.size);
  return id ? { id, sourceName, provenance } : undefined;
}

export function stackSlotFromMemoryRef(
  ref: IRMemoryRef,
): StackSlotId | undefined {
  if (!ref.base || typeof ref.offset !== "number") return undefined;
  return stackSlotFromBaseOffset(ref.base.name, ref.offset, ref.size);
}

export function stackStoreSlotFromInstruction(
  inst: IRInstruction,
): StackSlotId | undefined {
  if (inst.expr instanceof AssignExpression) {
    const dst = inst.expr.dst;
    if (dst instanceof MemoryExpression) {
      const slot = stackSlotFromMemoryRef(dst.memref);
      if (slot) return slot;
    }
  }

  const mnemonic = (inst.mnemonic || "").toLowerCase();
  const operands = inst.operands || [];
  if (/^st/.test(mnemonic)) {
    const memorySlot = operands
      .filter((op): op is IRMemoryRef => op instanceof IRMemoryRef)
      .map((op) => stackSlotFromMemoryRef(op))
      .find((slot): slot is StackSlotId => !!slot);
    if (memorySlot) return memorySlot;

    return operands
      .filter((op): op is IRRegister => op instanceof IRRegister)
      .map((op) => stackSlotFromBracketedRegister(op))
      .find((slot): slot is StackSlotId => !!slot);
  }

  if (/^mov/.test(mnemonic) && operands[0] instanceof IRMemoryRef) {
    return stackSlotFromMemoryRef(operands[0]);
  }

  return undefined;
}

export function stackSlotFromBaseOffset(
  base: string,
  offset: number,
  width?: number,
): StackSlotId | undefined {
  if (!isStackBase(base)) return undefined;
  const canonicalBase = canonicalStackBase(base);
  return {
    base: canonicalBase,
    baseRole: stackSlotBaseRole(canonicalBase),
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
  const aliases = getFrameAliases(base);
  if (aliases.includes("fp")) return "fp";
  if (aliases.includes("rbp")) return "rbp";
  return base;
}

function stackSlotBaseRole(base: string): StackSlotBaseRole {
  return FRAME_BASES.has(base) ? "frame" : "stack";
}

function stackSlotFromBracketedRegister(
  reg: IRRegister,
): StackSlotId | undefined {
  const match = reg.name.match(/^\[([a-z][a-z0-9]*)(?:,\s*#?(-?\d+))?\]$/i);
  if (!match) return undefined;
  const offset = match[2] ? Number(match[2]) : 0;
  if (!Number.isFinite(offset)) return undefined;
  return stackSlotFromBaseOffset(match[1], offset, reg.size);
}
