// Common normalization for imported runtime and framework symbol names.

import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

/** Remove radare2 flag prefixes and Mach-O leading symbol underscores. */
export function normalizeRuntimeSymbolName(name: string): string {
  return stripR2SymbolPrefix(String(name || "").trim()).replace(/^_+/, "");
}
