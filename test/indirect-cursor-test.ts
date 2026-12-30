import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { recoverIndirectCursors } from "../src/analysis/IndirectCursor.ts";

const r: [number, number] = [4, 8];
const v = (name: string) => new VarRefExpr(r, name);
const byte = TypeInfo.integer(8, false);
function parser(bits: number, copy: boolean) {
  const word = TypeInfo.integer(bits, false);
  const slot = TypeInfo.pointer(word, bits);
  const param = { name: "source", type: slot, weakType: true };
  const base = copy ? "slot" : "source";
  const local = new VariableDeclNode(r, base, slot, v("source"));
  local.weakType = true;
  const load = new MemExpr(r, v(base), word);
  const ptr = TypeInfo.pointer(byte, bits);
  const cursor = new VariableDeclNode(r, "p", ptr, load);
  cursor.weakType = true;
  const read = new MemExpr(r, v("p"), byte);
  const step = new AssignmentNode(
    r,
    v("p"),
    new BinaryExpr(r, BinaryOperator.Add, v("p"), new ConstExpr(r, 1)),
  );
  const target = new MemExpr(r, v(base), word);
  const store = new AssignmentNode(r, target, v("p"));
  const body = new BlockNode(r, [
    ...copy ? [local] : [],
    cursor,
    new VariableDeclNode(r, "c", byte, read),
    step,
    store,
  ]);
  const fn = new FunctionNode(r, "parse", {
    name: "parse",
    parameters: [param],
    returnType: byte,
  }, body);
  return {
    fn,
    body,
    load,
    read,
    step,
    store,
    local,
    param,
    target,
    slot,
    ptr,
    base,
  };
}
for (const bits of [32, 64]) {
  for (const copy of [true, false]) {
    const { fn, load, local, param, target, ptr } = parser(bits, copy);
    recoverIndirectCursors(fn, bits);
    if (
      param.type.underlyingType !== ptr ||
      copy && local.typeInfo !== param.type ||
      target.expr.typeInfo !== param.type || target.typeInfo !== ptr ||
      load.typeInfo !== ptr
    ) throw Error(fn.toString());
  }
}
type Example = ReturnType<typeof parser>;
for (
  const conflict of [
    (p: Example) => p.param.weakType = false,
    (p: Example) => p.local.weakType = false,
    (p: Example) => p.load.typeInfo = byte,
    (p: Example) => p.read.typeInfo = p.slot,
    (p: Example) => p.step.value = v("other"),
    (p: Example) => p.store.value = v("other"),
    (p: Example) => p.body.statements.pop(),
    (p: Example) => p.body.statements.push(new ReturnNode(r, v(p.base))),
    (p: Example) =>
      p.body.statements.push(new AssignmentNode(r, v("source"), v("other"))),
    (p: Example) =>
      p.body.statements.push(new VariableDeclNode(r, p.base, p.slot)),
  ]
) {
  const p = parser(64, true);
  conflict(p);
  recoverIndirectCursors(p.fn, 64);
  if (p.param.type !== p.slot || p.local.typeInfo !== p.slot) {
    throw Error(p.fn.toString());
  }
}
