// Common normalization for imported runtime and framework symbol names.

/** Remove radare2 flag prefixes and Mach-O leading symbol underscores. */
export function normalizeRuntimeSymbolName(name: string): string {
  return String(name || "").trim()
    .replace(/^(?:sym\.imp\.|sym\.|imp\.|reloc\.)/, "")
    .replace(/^_+/, "");
}
