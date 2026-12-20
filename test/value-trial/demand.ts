import type { IRBasicBlock } from "../../src/ir/IR.ts";
import type { Build } from "./baseline.ts";
import { type Atom, index } from "./index.ts";

// Follow one ordered tuple per edge. A seen state contributes no new
// constants. Swaps revisit the block with a different permutation.
export const demand: Build = (fn) => {
  const local = index(fn);
  const cache = new Map<string, Atom | null>();
  function exit(b: IRBasicBlock, n: string) {
    const key = b.addr + ":" + n;
    if (!cache.has(key)) cache.set(key, local(b, Infinity, n));
    return cache.get(key)!;
  }
  return ({ block, before, names }) => {
    const pending: [IRBasicBlock, (Atom | null)[]][] = [[
      block,
      names.map((n) => local(block, before, n)),
    ]];
    const seen = new Set<string>(), out = new Set<string>();
    for (const [b, row] of pending) {
      if (row.includes(null)) return [];
      if (row.every((v) => typeof v === "number")) {
        out.add(row.join(","));
        continue;
      }
      if (b.addr === fn.addr || !b.predecessors.size) return [];
      const key = b.addr + ":" + row.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 256) throw Error("demand state budget");
      for (const p of b.predecessors) {
        pending.push([
          p,
          row.map((v) => typeof v === "string" ? exit(p, v) : v),
        ]);
      }
    }
    return [...out].sort();
  };
};
