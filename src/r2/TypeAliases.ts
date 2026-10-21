/** Exact typedef entries from r2's type store; values are declarations, not commands. */
export function typeAliasesFromStore(store: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const line of store.split("\n")) {
    const match = /^typedef\.([A-Za-z_]\w*)=(.+)$/.exec(line);
    if (match && match[2].length <= 4096) {
      aliases.set(match[1], match[2].trim());
    }
  }
  return aliases;
}
