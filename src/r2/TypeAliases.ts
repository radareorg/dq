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

/** DWARF's exact function-start address to type-store key association. */
export function functionTypeLinksFromStore(store: string): Map<number, string> {
  const links = new Map<number, string>();
  for (const line of store.split("\n")) {
    const match = /^fcnlink\.([0-9a-fA-F]{1,16})=([A-Za-z_]\w*)$/.exec(line);
    if (!match) continue;
    const address = Number(BigInt(`0x${match[1]}`));
    if (Number.isSafeInteger(address)) links.set(address, match[2]);
  }
  return links;
}
