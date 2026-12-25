import { hasFixedBaseOffset, type IRMemoryRef } from "./IR.ts";
import { storageBitWidth } from "./Storage.ts";
import {
  ArchModel,
  canonicalFrameBase,
  isFrameBaseName,
  isStackBase,
} from "../arch/ArchUtils.ts";

export type StackSlotBaseRole = "stack" | "frame";

export interface StackSlotId {
  base: string;
  baseRole: StackSlotBaseRole;
  offset: number;
  width?: number;
}

export function stackSlotFromMemoryRef(
  ref: IRMemoryRef,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (!hasFixedBaseOffset(ref)) return undefined;
  return stackSlotFromBaseOffset(
    ref.base.name,
    ref.offset,
    storageBitWidth(ref),
    arch,
  );
}

export function stackSlotFromBaseOffset(
  base: string,
  offset: number,
  width?: number,
  arch?: ArchModel,
): StackSlotId | undefined {
  if (!(arch ? arch.isStackBase(base) : isStackBase(base))) return undefined;
  if (!Number.isSafeInteger(offset)) return;
  const canonicalBase = arch?.stackBaseName(base) ?? canonicalFrameBase(base);
  return {
    base: canonicalBase,
    baseRole: arch
      ? (arch.isFramePointer(base) ? "frame" : "stack")
      : stackSlotBaseRole(canonicalBase),
    offset,
    width,
  };
}

function stackSlotBaseRole(base: string): StackSlotBaseRole {
  return isFrameBaseName(base) ? "frame" : "stack";
}
