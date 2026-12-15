// Common normalization for imported runtime and framework symbol names.

import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

/** Remove radare2 flag prefixes and Mach-O leading symbol underscores. */
export function normalizeRuntimeSymbolName(name: string): string {
  return stripR2SymbolPrefix(String(name || "").trim()).replace(/^_+/, "");
}

/** ARM64 ARC entry points naming their operand preserve the ordinary argument
 * bank. In particular a release is never a producer of the next x0. */
export function arcOperandRegister(name: string): string | undefined {
  return /^(?:swift|objc)_(?:release|retain)_(x(?:[0-9]|1\d|2[0-8]))$/.exec(
    normalizeRuntimeSymbolName(name),
  )?.[1];
}
