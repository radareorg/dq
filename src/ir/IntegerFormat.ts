import { exactInteger } from "./ConstantFolding.ts";

/** Presentation evidence from ahi; it never changes the machine value. */
export interface IntegerFormat {
  base: number;
  bits: number;
  /** Default literal presentation preserves the value rather than reinterpreting bits. */
  literal?: boolean;
}

export function formatHintedInteger(
  value: unknown,
  format: IntegerFormat | undefined,
  python = false,
): string | undefined {
  if (
    !format || ![2, 8, 10, 11, 16, 32].includes(format.base) ||
    !Number.isInteger(format.bits) || format.bits < 1 || format.bits > 64 ||
    (typeof value !== "number" && typeof value !== "bigint")
  ) return undefined;
  const exact = exactInteger(value);
  if (exact === undefined) return undefined;
  if (format.base === 16 && format.literal) {
    return `${exact < 0n ? "-" : ""}0x${
      (exact < 0n ? -exact : exact).toString(16)
    }`;
  }
  const unsigned = BigInt.asUintN(format.bits, exact);
  if (format.base === 32) {
    // ahi i uses the least-significant octet first, independently of target endianness.
    const ip = [0n, 8n, 16n, 24n].map((shift) =>
      Number((unsigned >> shift) & 255n)
    ).join(".");
    const hex = `0x${unsigned.toString(16)}`;
    return python ? `(${hex}, "${ip}")[0]` : `${hex} /* ${ip} */`;
  }
  if (format.base === 10) return String(BigInt.asIntN(format.bits, exact));
  if (format.base === 11) return String(unsigned);
  if (format.base === 16) return `0x${unsigned.toString(16)}`;
  if (format.base === 2) return `0b${unsigned.toString(2)}`;
  return unsigned === 0n
    ? "0"
    : `${python ? "0o" : "0"}${unsigned.toString(8)}`;
}
