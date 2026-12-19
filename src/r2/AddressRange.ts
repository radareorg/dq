import type { InstructionInfo } from "./RadareInterface.ts";

/** Numeric address queries must never contain a sign, fraction or rounded bits. */
export function isAddress(addr: number): boolean {
  return Number.isSafeInteger(addr) && addr >= 0;
}

export function isReadRange(addr: number, length: number): boolean {
  return isAddress(addr) && Number.isSafeInteger(length) && length > 0 &&
    length - 1 <= Number.MAX_SAFE_INTEGER - addr;
}

/** Structured execution metadata must describe the entire encoding. */
export function hasInstructionBytes(op: InstructionInfo): boolean {
  const size = op.size ?? 0;
  return isReadRange(op.addr ?? op.offset, size) &&
    typeof op.bytes === "string" && op.bytes.length === 2 * size &&
    /^[0-9a-f]+$/i.test(op.bytes);
}
