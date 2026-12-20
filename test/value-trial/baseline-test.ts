import { baseline, tuple } from "./baseline.ts";
import { liftPair } from "./pair.ts";
const fn = liftPair();
const { read, exits, snapshots } = baseline(fn);
const block = fn.basicBlocks.get(fn.addr + 28)!;
const before = block.instructions.findIndex((i) => i.isCall());
const names = ["x0", "x1"];
const atCall = read({ block, before, names });
const edges = [...block.predecessors].map(
  (p) => [p.addr - fn.addr, tuple(exits.get(p.addr), names)],
).sort();
console.log(JSON.stringify({ atCall, edges, snapshots: snapshots.size }));
if (atCall.length || JSON.stringify(edges) !== '[[20,"22,2"],[8,"11,1"]]') {
  throw Error("unexpected pair trace");
}
