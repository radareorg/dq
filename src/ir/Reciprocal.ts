// Recover d from the rounded-up reciprocal m = ceil(2^shift / d).
// For |x| < 2^k, error * |x| < 2^shift proves that the approximation
// cannot move a quotient across the next multiple of d. For signed input
// the negative endpoint may attain equality. Adding the sign correction
// after floor division still rounds it towards zero. That correction needs
// strictly positive error (negative exact multiples must round down first).
export function reciprocalDivisor(
  bits: number,
  multiplier: bigint,
  shift: bigint,
  signed: boolean,
): bigint | undefined {
  if (![8, 16, 32, 64].includes(bits)) return;
  const width = BigInt(bits);
  if (
    shift < width || shift >= 2n * width ||
    multiplier <= 0n || multiplier >= (1n << width)
  ) return;
  const scale = 1n << shift;
  const divisor = (scale + multiplier - 1n) / multiplier;
  const magnitude = width - (signed ? 1n : 0n);
  if (divisor < 2n || divisor >= (1n << magnitude)) return;
  const error = multiplier * divisor - scale;
  if ((signed && error === 0n) || error > (scale >> magnitude)) return;
  return divisor;
}
