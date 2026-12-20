import { baseline, type Build, tuple } from "./baseline.ts";
import { registerWriteBefore } from "../../src/analysis/RegisterInputs.ts";
import { arch } from "./pair.ts";

// The join prefix must preserve the queried tuple. No partial answer.
export const exits: Build = (fn) => {
  const { read, exits } = baseline(fn);
  return (q) => {
    const direct = read(q);
    if (direct.length) return direct;
    const { block, before, names } = q;
    if (
      block.addr === fn.addr ||
      names.some((name) =>
        registerWriteBefore(block.instructions, before, name, arch, {
          preserved: true,
        }) !== undefined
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
