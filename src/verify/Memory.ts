import { bv } from "./Machine.ts";

export interface Bounds {
  cells: string[];
  violations: string[];
}

export function disjoin(terms: string[]): string {
  return terms.reduce((a, b) => `(or ${a} ${b})`);
}

// Locations are fixed at entry. Alignment makes any two cells identical
// or disjoint, so updating every matching location also handles aliases.
export function memoryAccess(
  bounds: Bounds,
  guard: string,
  regs: string[],
  address: string,
  store: string | undefined,
  define: (value: string) => string,
) {
  const matches = bounds.cells.map((cell) => `(= ${address} ${cell})`);
  if (!matches.length) throw Error("memory requires declared cells");
  bounds.violations.push(`(and ${guard} (not ${disjoin(matches)}))`);
  let value = bv(0, 64);
  for (const [i, match] of matches.entries()) {
    const slot = 32 + i;
    if (store !== undefined) {
      regs[slot] = define(`(ite ${match} ${store} ${regs[slot]})`);
    } else value = `(ite ${match} ${regs[slot]} ${value})`;
  }
  return value;
}
