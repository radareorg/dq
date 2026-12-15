/** Skip unrelated SDB rows without splitting the whole type store for each index. */
export function* typeStoreRows(store: string, prefix: string) {
  let start = store.indexOf(prefix);
  while (start >= 0 && start < store.length) {
    const end = store.indexOf("\n", start);
    if (start === 0 || store[start - 1] === "\n") {
      yield store.slice(start, end < 0 ? undefined : end);
    }
    if (end < 0) return;
    start = store.indexOf(prefix, end + 1);
  }
}

/** Exact typedef entries from r2's type store; values are declarations, not commands. */
export function typeAliasesFromStore(store: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const line of typeStoreRows(store, "typedef.")) {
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
  for (const line of typeStoreRows(store, "fcnlink.")) {
    const match = /^fcnlink\.([0-9a-fA-F]{1,16})=([A-Za-z_]\w*)$/.exec(line);
    if (!match) continue;
    const address = Number(BigInt(`0x${match[1]}`));
    if (Number.isSafeInteger(address)) links.set(address, match[2]);
  }
  return links;
}
