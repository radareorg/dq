import {
  AstNode,
  BlockNode,
  ConstExpr,
  GotoNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRBasicBlock } from "../src/ir/IR.ts";
import {
  simplifyRegionLoops,
  structureLoopRegions,
} from "../src/structurer/LoopRegions.ts";

const blocks = new Map<IRBasicBlock, AstNode[]>();
const nodes = Array.from({ length: 9 }, (_, i) => new IRBasicBlock(i));
function block(id: number, name: string, ...edges: number[]) {
  const range: [number, number] = [id, id + 1];
  const stmts: AstNode[] = [];
  for (const e of edges) nodes[id].addSuccessor(nodes[e]);
  if (edges.length === 2) {
    stmts.push(
      new IfNode(
        range,
        new VarRefExpr(range, name),
        new BlockNode(range, [new GotoNode(range, edges[0])]),
      ),
    );
  } else if (edges.length === 1) stmts.push(new VarRefExpr(range, name));
  else stmts.push(new ReturnNode(range, new ConstExpr(range, id)));
  blocks.set(nodes[id], stmts);
}
// Entry jumps past the latch. A match exits early, failure retries until empty.
block(0, "empty", 6, 2);
block(1, "retry", 2, 5);
block(2, "skip", 1, 3);
block(3, "found", 4, 1);
block(4, "match");
block(5, "fallback");
block(6, "empty");
const loops = [{ header: 2, blocks: new Set([1, 2, 3]) }];
const result = structureLoopRegions(0, blocks, loops)?.map((n) => n.toString())
  .join(" ");
if (
  !result ||
  !/do .*skip.*found.*return 4.*while .*retry.*return 5/s.test(result) ||
  !result.includes("return 6") || result.includes("goto")
) throw Error(result ?? "missing region");
block(7, "second entry", 1);
if (structureLoopRegions(0, blocks, loops)) {
  throw Error("accepted external entry to latch");
}

// Both a bypass and a nested guard converge on the same allocation test.
blocks.clear();
for (const node of nodes) {
  node.predecessors.clear();
  node.successors.clear();
}
block(0, "bypass", 3, 1);
block(1, "fits", 3, 2);
block(2, "grow", 3);
block(3, "allocate", 4, 5);
block(4, "buffer", 6);
block(5, "emptyStorage", 6);
block(6, "result");
const forward = structureLoopRegions(0, blocks, []);
const rendered = forward?.map((n) => n.toString()).join(" ");
if (
  forward?.length !== 3 ||
  !(forward[0] instanceof IfNode && forward[1] instanceof IfNode &&
    forward[2] instanceof ReturnNode) ||
  !/!bypass.*!fits.*grow.*allocate.*buffer.*else.*emptyStorage.*return 6/s.test(
    rendered ?? "",
  )
) throw Error(rendered ?? "missing forward join");

// Both the update and the test have an external entry.
blocks.clear();
for (const node of nodes) {
  node.predecessors.clear();
  node.successors.clear();
}
block(0, "shortInput", 1, 2);
block(1, "accumulate", 2);
block(2, "remaining", 1, 3);
block(3, "exit");
const remainder = structureLoopRegions(0, blocks, [])?.map((n) => n.toString())
  .join(" ");
if (
  !remainder ||
  !/shortInput.*remaining.*do .*accumulate.*while .*remaining.*return 3/s.test(
    remainder,
  )
) throw Error(remainder ?? "missing scalar remainder");

// The depth of each diamond is one even in a function with hundreds of
// blocks. Reverse the layout so physical adjacency cannot supply a join.
blocks.clear();
nodes.length = 0;
const count = 128;
for (let i = 0; i <= count * 3; i++) nodes.push(new IRBasicBlock(i));
block(count * 3, "exit");
for (let i = count - 1; i >= 0; i--) {
  const at = i * 3;
  block(at, "test" + i, at + 1, at + 2);
  block(at + 1, "yes" + i, at + 3);
  block(at + 2, "no" + i, at + 3);
}
const chain = structureLoopRegions(0, blocks, []);
if (
  !chain || chain.length !== count + 1 || !(chain.at(-1) instanceof ReturnNode)
) {
  throw Error("missing common continuation in large graph");
}
for (let i = 0; i < count; i++) {
  const branch = chain[i];
  if (
    !(branch instanceof IfNode) || branch.condition.toString() !== "test" + i ||
    branch.thenBlock.statements[0].toString() !== "yes" + i ||
    branch.elseBlock?.statements[0].toString() !== "no" + i
  ) {
    throw Error("wrong diamond at " + i);
  }
}
nodes[count * 3 - 1].successors.clear();
nodes[count * 3 - 1].addSuccessor(nodes[1]);
if (structureLoopRegions(0, blocks, [])) throw Error("accepted a cycle");

// A failed header test and an early break use separate jump-only
// trampolines to a common return. Emit the return once after the loop.
blocks.clear();
for (const node of nodes) {
  node.predecessors.clear();
  node.successors.clear();
}
block(0, "more", 1, 3);
block(1, "found", 4, 2);
block(2, "step", 0);
block(3, "normal", 5);
block(4, "early", 5);
block(5, "finish");
for (const id of [3, 4]) blocks.set(nodes[id], [new GotoNode([id, id + 1], 5)]);
const ring = [{ header: 0, blocks: new Set([0, 1, 2]) }];
const shared = structureLoopRegions(0, blocks, ring)?.map((n) => n.toString())
  .join(" ");
if (shared?.match(/return 5/g)?.length !== 1 || !shared.includes("step")) {
  throw Error(shared);
}
// Even with work before the header test, the two checks can be
// sequential guards. The update stays after both checks, exactly once.
blocks.get(nodes[0])!.unshift(new VarRefExpr([0, 1], "read"));
const guarded = structureLoopRegions(0, blocks, ring)!;
simplifyRegionLoops(guarded);
const guards = guarded.map((n) => n.toString()).join(" ");
if (
  !/read.*more.*break.*found.*break.*step/s.test(guards) ||
  /else|continue/.test(guards) || guards.match(/step/g)?.length !== 1
) throw Error(guards);
blocks.get(nodes[0])!.shift();
blocks.set(nodes[4], [
  new VarRefExpr([4, 5], "cleanup"),
  new GotoNode([4, 5], 5),
]);
const withWork = structureLoopRegions(0, blocks, ring)?.map((n) => n.toString())
  .join(" ");
if (!withWork?.includes("cleanup")) throw Error("lost side exit work");

// A header failure goes to the epilogue directly. A successful search
// also reaches that epilogue, after recording the result on its exit edge.
nodes[0].successors.delete(nodes[3]);
nodes[3].predecessors.delete(nodes[0]);
nodes[3].successors.clear();
nodes[5].predecessors.delete(nodes[3]);
blocks.delete(nodes[3]);
block(0, "more", 1, 5);
const cleaned = structureLoopRegions(0, blocks, ring)!;
simplifyRegionLoops(cleaned);
const text = cleaned.map((n) => n.toString()).join(" ");
if (
  text.match(/return 5/g)?.length !== 1 ||
  !/while \(more\).*found.*cleanup.*break.*step.*return 5/s.test(text) ||
  text.includes("continue")
) throw Error(text);

// A third exit returns a different value. It must not split the shared
// continuation of the failed loop test and the break.
blocks.clear();
for (const node of nodes) {
  node.predecessors.clear();
  node.successors.clear();
}
block(0, "more", 1, 3);
block(1, "found", 4, 2);
block(2, "error", 6, 0);
block(3, "normal", 5);
block(4, "early", 5);
block(5, "finish");
block(6, "failure");
for (const id of [3, 4]) blocks.set(nodes[id], [new GotoNode([id, id + 1], 5)]);
const mixed = structureLoopRegions(0, blocks, ring)!;
simplifyRegionLoops(mixed);
const exits = mixed.map((n) => n.toString()).join(" ");
if (
  exits.match(/return 5/g)?.length !== 1 ||
  !/while \(more\).*found.*break.*error.*return 6.*return 5/s.test(exits)
) throw Error(exits);
