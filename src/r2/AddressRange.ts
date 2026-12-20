import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import type { InstructionInfo, Radare2Interface } from "./RadareInterface.ts";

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

/** Only callers that proved a literal-pool reference may read the word. */
export function readLiteralWord(
  r2: Radare2Interface,
  address: number,
  requiredOrder?: "little" | "big",
): number | undefined {
  if (!isReadRange(address, 4)) return;
  const order = r2.getByteOrder?.();
  if (!order || requiredOrder && order !== requiredOrder) return;
  const bytes = r2.readBytes?.(address, 4);
  if (
    bytes?.length !== 4 ||
    !bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) return;
  return Number(
    integerFromBytes(bytes, 0, integerSemantics(32), order === "little"),
  );
}
