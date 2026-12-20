import { baseline, type Build, tuple } from "./baseline.ts";
import { writes } from "./index.ts";

// The join prefix must preserve the queried tuple. No partial answer.
export const exits: Build = (fn) => {
  const { read, exits } = baseline(fn);
  return (q) => {
    const direct = read(q);
    if (direct.length) return direct;
    const { block, before, names } = q;
    if (
      block.addr === fn.addr ||
      writes(block).some((w) =>
        w.at < before && (w.dst === "*" || names.includes(w.dst))
      )
    ) return [];
    const out = new Set<string>();
    for (const p of block.predecessors) {
      const value = tuple(exits.get(p.addr), names);
      if (value === undefined) return [];
      out.add(value);
    }
    return [...out].sort();
  };
};
