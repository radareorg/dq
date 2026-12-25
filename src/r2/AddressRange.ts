/** Numeric address queries must never contain a sign, fraction or rounded bits. */
export function isAddress(addr: number): boolean {
  return Number.isSafeInteger(addr) && addr >= 0;
}

export function isReadRange(addr: number, length: number): boolean {
  return isAddress(addr) && Number.isSafeInteger(length) && length > 0 &&
    length - 1 <= Number.MAX_SAFE_INTEGER - addr;
}
