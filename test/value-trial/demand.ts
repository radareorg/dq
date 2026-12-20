import {
  registerDefinitionBefore,
  registerWriteIndex,
} from "../../src/analysis/RegisterInputs.ts";
import { arch } from "./pair.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IROpcode,
  RegisterExpression,
} from "../../src/ir/IR.ts";
import type { Build } from "./baseline.ts";
import { type Atom, index, writes } from "./index.ts";

// Follow one ordered tuple per edge. A seen state contributes no new
// constants. Swaps revisit the block with a different permutation.
export const demand: Build = (fn) => solve(fn, index(fn));
export const lazy: Build = (fn) => {
  const logs = new Map<IRBasicBlock, ReturnType<typeof writes>>();
  return solve(fn, (block, before, name) => {
    if (!logs.has(block)) logs.set(block, writes(block).reverse());
    let value: Atom = name;
    for (const w of logs.get(block)!) {
      if (w.at >= before || (w.dst !== value && w.dst !== "*")) continue;
      if (typeof w.src !== "string") return w.src;
      value = w.src;
    }
    return value;
  });
};
// Reuse the production local query on this scalar subset. A pure direct
// branch at a known predecessor exit only changes the program counter.
export const scan: Build = (fn) => scanning(fn, false);
export const spans: Build = (fn) => scanning(fn, true);
function scanning(fn: Parameters<Build>[0], reuse: boolean) {
  const readers = new Map<
    IRBasicBlock,
    ReturnType<typeof registerWriteIndex>
  >();
  return solve(fn, (b, before, name) => {
    if (reuse && !readers.has(b)) {
      readers.set(
        b,
        registerWriteIndex(b.instructions, arch, { preserved: true }),
      );
    }
    const list = b.instructions;
    let end = Math.min(before, list.length);
    const tail = list[end - 1];
    if (
      before === Infinity && tail?.opcode === IROpcode.Jmp &&
      !tail.unlifted?.length && instructionExprs(tail).length === 1 &&
      instructionExprs(tail).every((e) =>
        e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
        arch.isProgramCounter(e.dst.register.name) &&
        e.src instanceof ConstantExpression
      )
    ) end--;
    while (end) {
      const def = reuse
        ? readers.get(b)!.definition(name, end)
        : registerDefinitionBefore(list, end, name, arch, {
          preserved: true,
        });
      if (def === undefined) return name;
      if (!def) return null;
      if (def.src instanceof ConstantExpression) {
        const n = Number(def.src.constant.value);
        return Number.isSafeInteger(n) && n >= 0 && n <= 0x7fffffff ? n : null;
      }
      if (
        !(def.src instanceof RegisterExpression) ||
        !/^x[0-3]$/.test(def.src.register.name) ||
        instructionExprs(list[def.idx]).length !== 1
      ) return null;
      name = def.src.register.name;
      end = def.idx;
    }
    return name;
  });
}
function solve(
  fn: Parameters<Build>[0],
  local: ReturnType<typeof index>,
): ReturnType<Build> {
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
}
