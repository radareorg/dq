import {
  type AstNode,
  BlockNode,
  BreakNode,
  GotoNode,
  IfNode,
  LoopNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { statementTerminates } from "../src/ast/AstTraversal.ts";
import { IRBasicBlock } from "../src/ir/IR.ts";
import { structureLoopRegions } from "../src/structurer/LoopRegions.ts";

const range: [number, number] = [0, 4];
const h = new IRBasicBlock(0),
  left = new IRBasicBlock(4),
  right = new IRBasicBlock(8);
h.addSuccessor(left);
h.addSuccessor(right);
left.addSuccessor(h);
right.addSuccessor(h);
const blocks = new Map<IRBasicBlock, AstNode[]>([
  [h, [
    new IfNode(
      range,
      new VarRefExpr(range, "test"),
      new BlockNode(range, [new GotoNode(range, 4)]),
    ),
  ]],
  [left, [new VarRefExpr([4, 8], "left"), new GotoNode([4, 8], 0)]],
  [right, [new VarRefExpr([8, 12], "right"), new GotoNode([8, 12], 0)]],
]);
const loops = [4, 8].map((tail) => ({ header: 0, blocks: new Set([0, tail]) }));
const result = structureLoopRegions(0, blocks, loops);
const loop = result?.[0];
if (
  result?.length !== 1 || !(loop instanceof LoopNode) ||
  !statementTerminates(loop)
) {
  throw Error("missing terminal loop");
}
const body = loop.body.toString();
if (!/if.*left.*else.*right/s.test(body) || /while|goto/.test(body)) {
  throw Error(body);
}
loop.body.statements.push(new BreakNode(range));
if (statementTerminates(loop)) {
  throw Error("loop with a break may fall through");
}
const spin = new IRBasicBlock(12);
spin.addSuccessor(spin);
const empty = structureLoopRegions(
  12,
  new Map([[spin, [new GotoNode([12, 14], 12)]]]),
  [{ header: 12, blocks: new Set([12]) }],
);
if (
  !empty || empty.length !== 1 || !(empty[0] instanceof LoopNode) ||
  !statementTerminates(empty[0]) || empty[0].body.statements.length
) throw Error("bad self loop");
