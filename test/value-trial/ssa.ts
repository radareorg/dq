import type { IRBasicBlock } from "../../src/ir/IR.ts";
import type { Build } from "./baseline.ts";
import { index } from "./index.ts";

type Value = number | null | Parameter;
type Parameter = {
  id: number;
  block: IRBasicBlock;
  incoming: Map<IRBasicBlock, Value>;
  uses: Set<number>;
};

// Materialize only demanded block parameters. Install the identity before
// following backedges. Copies share the producer and constants are interned
// by numeric value in this deliberately pure subset.
export const ssa: Build = (fn) => {
  const local = index(fn);
  const params = new Map<string, Parameter>();
  function resolve(
    b: IRBasicBlock,
    before: number,
    n: string,
    user: number,
    hops = 0,
  ): Value {
    if (hops > 256) throw Error("SSA chain budget");
    const v = local(b, before, n);
    if (typeof v !== "string") return v;
    if (b.addr === fn.addr || !b.predecessors.size) return null;
    if (b.predecessors.size === 1) {
      return resolve([...b.predecessors][0], Infinity, v, user, hops + 1);
    }
    const key = b.addr + ":" + v;
    let arg = params.get(key);
    if (!arg) {
      if (params.size >= 256) throw Error("parameter budget");
      arg = {
        id: params.size + 1,
        block: b,
        incoming: new Map(),
        uses: new Set(),
      };
      params.set(key, arg);
      for (const p of b.predecessors) {
        arg.incoming.set(p, resolve(p, Infinity, v, arg.id));
      }
    }
    arg.uses.add(user);
    return arg;
  }
  return ({ block, before, names }) => {
    const pending = [
      names.map((n) =>
        resolve(block, before, n, -block.instructions[before].addr)
      ),
    ];
    const seen = new Set<string>(), out = new Set<string>();
    for (const row of pending) {
      if (row.includes(null)) return [];
      const param = row.find((v) => typeof v === "object" && v !== null);
      if (!param) {
        out.add(row.join(","));
        continue;
      }
      const key = row.map((v) => typeof v === "number" ? v : "p" + v!.id).join(
        ",",
      );
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 256) throw Error("SSA state budget");
      for (const p of param.block.predecessors) {
        pending.push(
          row.map((v) =>
            typeof v === "number"
              ? v
              : v!.block === param.block
              ? v!.incoming.get(p)!
              : null
          ),
        );
      }
    }
    return [...out].sort();
  };
};
