import { exactInteger } from "./ConstantFolding.ts";

/** Presentation evidence from ahi; it never changes the machine value. */
export interface IntegerFormat {
  base: number;
  bits: number;
}

export function formatHintedInteger(
  value: unknown,
  format: IntegerFormat | undefined,
  python = false,
): string | undefined {
  if (
    !format || ![2, 8, 10, 11, 16].includes(format.base) ||
    !Number.isInteger(format.bits) || format.bits < 1 || format.bits > 64 ||
    (typeof value !== "number" && typeof value !== "bigint")
  ) return undefined;
  const exact = exactInteger(value);
  if (exact === undefined) return undefined;
  const unsigned = BigInt.asUintN(format.bits, exact);
  if (format.base === 10) return String(BigInt.asIntN(format.bits, exact));
  if (format.base === 11) return String(unsigned);
  if (format.base === 16) return `0x${unsigned.toString(16)}`;
  if (format.base === 2) return `0b${unsigned.toString(2)}`;
  return unsigned === 0n
    ? "0"
    : `${python ? "0o" : "0"}${unsigned.toString(8)}`;
}
