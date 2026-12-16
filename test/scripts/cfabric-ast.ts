import {
  type AddrRange,
  BlockNode,
  cloneAst,
  ConstExpr,
  LoopNode,
  LoopType,
  ReturnNode,
  VarRefExpr,
} from "../../src/ast/HighLevelAST.ts";
const range: AddrRange = [12, 16];
const value = new ConstExpr(range, 42);
const result = new ReturnNode(range, value);
console.log(result.toString(2));
const block = new BlockNode(range, [result]);
console.log(block.toString());
const copy = cloneAst(block);
console.log(
  copy !== block,
  copy instanceof BlockNode,
  copy.statements[0] !== block.statements[0],
  copy.addrRange === block.addrRange,
);
const loop = new LoopNode(
  range,
  LoopType.While,
  undefined,
  new VarRefExpr(range, "ready"),
  undefined,
  copy,
);
console.log(loop.toString(1));
console.log(result.accept({ visitReturn: (entry) => entry.toString(1) }));
console.log(value.accept({ visitConst: (entry) => entry.value }));
console.log(new LoopNode(range, LoopType.For).toString(2));
const cache = new Map([["key", value]]);
console.log(cloneAst(cache) === cache);
