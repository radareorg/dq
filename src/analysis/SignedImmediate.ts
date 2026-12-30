// Disassemblers can print a signed operand as its raw unsigned bit pattern.
// Accept both forms, rejecting values which would require truncation.
export function signedImmediate(
  literal: string,
  bits: 8 | 16 | 32 | 64,
): number | bigint | undefined {
  if (!/^-?(?:0x[\da-f]+|\d+)$/i.test(literal)) return;
  const negative = literal.startsWith("-");
  const magnitude = BigInt(negative ? literal.slice(1) : literal);
  const raw = negative ? -magnitude : magnitude;
  const value = BigInt.asIntN(bits, raw);
  if (raw !== value && raw !== BigInt.asUintN(bits, raw)) return;
  return Number.isSafeInteger(Number(value)) ? Number(value) : value;
}
