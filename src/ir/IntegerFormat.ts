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

/**
 * Present values that fall inside a microcontroller memory map in hex.
 * Ordinary integers keep decimal formatting, but an address such as
 * `1073759232` hides the register it names; `0x40004400` does not.
 */
const MEMORY_MAPPED_RANGES: [bigint, bigint][] = [
  [0x08000000n, 0x0c000000n], // on-chip flash (execute-in-place window)
  [0x1fff0000n, 0x20020000n], // system memory, option bytes, SRAM
  [0x40000000n, 0x40100000n], // peripheral registers (APB/AHB)
  [0x42000000n, 0x44000000n], // Cortex-M bit-band aliases
  [0x60000000n, 0x64000000n], // external memory banks
  [0xa0000000n, 0xa0001000n], // external memory controller registers
  [0xe0000000n, 0xe0100000n], // Cortex-M private peripheral bus
];

export function formatMemoryMappedInteger(
  value: unknown,
): string | undefined {
  if (typeof value !== "number" && typeof value !== "bigint") {
    return undefined;
  }
  const exact = exactInteger(value);
  if (exact === undefined || exact < 0n) return undefined;
  const mapped = MEMORY_MAPPED_RANGES.some(([start, end]) =>
    exact >= start && exact < end
  );
  return mapped ? `0x${exact.toString(16)}` : undefined;
}
