// Compiled as a single object and linked by the system C compiler. Each
// nonzero exit code identifies a failed predicate without a runtime logger.
import { isAddress, isReadRange } from "../../src/r2/AddressRange.ts";

function main(): number {
  const max = Number.MAX_SAFE_INTEGER;
  if (!isAddress(0) || !isAddress(max) || isAddress(max + 1)) return 1;
  if (isAddress(-1) || isAddress(1.5) || isAddress(Number.POSITIVE_INFINITY)) {
    return 2;
  }
  if (!isReadRange(max, 1) || !isReadRange(max - 1, 2)) return 3;
  if (isReadRange(max, 2) || isReadRange(max - 1, 3)) return 4;
  if (isReadRange(1, 0) || isReadRange(1, 1.5) || isReadRange(-1, 1)) return 5;
  return 0;
}
