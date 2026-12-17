import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ExprNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  rewriteTypedMemoryAccess,
  structAccess,
  type StructLayouts,
} from "../src/structurer/TypedMemoryAccess.ts";

const r: [number, number] = [4, 8];
const layouts: StructLayouts = new Map([
  ["Node", [
    { name: "next", type: "struct Node *", offset: 0, size: 8 },
    { name: "pair", type: "struct Pair", offset: 8, size: 8 },
  ]],
  ["Pair", [
    { name: "x", type: "int", offset: 0, size: 4 },
    { name: "y", type: "int", offset: 4, size: 4 },
  ]],
]);
const p = new VarRefExpr(r, "p");
function check(name: string, ok: boolean) {
  if (!ok) throw Error(name);
  console.log("PASS " + name);
}

function access(
  pointeeBits: number,
  bits: number,
  offset: ExprNode,
  store = false,
) {
  const pointer = TypeInfo.pointer(TypeInfo.integer(pointeeBits, false));
  const base = new VarRefExpr(r, "x8", pointer);
  const load = new MemExpr(
    r,
    new BinaryExpr(r, BinaryOperator.Add, base, offset),
    TypeInfo.integer(bits, false),
  );
  if (store) {
    const assignment = new AssignmentNode(r, load, new ConstExpr(r, 0));
    rewriteTypedMemoryAccess(new BlockNode(r, [assignment]), layouts);
    return assignment.target;
  }
  const ret = new ReturnNode(r, load);
  rewriteTypedMemoryAccess(new BlockNode(r, [ret]), layouts);
  return ret.expr;
}

const at40 = new ConstExpr(r, 40);
check(
  "a pointer load through a byte pointer retains its width",
  access(8, 64, at40) instanceof MemExpr,
);
check(
  "a narrow store through a word pointer stays narrow",
  access(64, 32, at40, true) instanceof MemExpr,
);
check(
  "a matching load becomes a subscript",
  access(64, 64, at40)?.toString() === "x8[5]",
);
const scaled = new BinaryExpr(
  r,
  BinaryOperator.Mul,
  new VarRefExpr(r, "i"),
  new ConstExpr(r, 4),
);
check(
  "scaled subscripts still require matching widths",
  access(32, 64, scaled) instanceof MemExpr,
);
check(
  "matching scaled access",
  access(32, 32, scaled) instanceof ArrayAccessExpr,
);
check(
  "a recursive pointer field is a leaf",
  structAccess(p, "Node", 0, layouts, true, 8)?.toString() === "p->next",
);
check(
  "nested member widths are checked at the leaf",
  structAccess(p, "Node", 12, layouts, true, 4)?.toString() === "p->pair.y",
);
check(
  "a combined load cannot alias one field",
  !structAccess(p, "Node", 8, layouts, true, 8),
);
