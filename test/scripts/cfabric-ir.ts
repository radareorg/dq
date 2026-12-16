import {
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  walkIR,
} from "../../src/ir/IR.ts";
const reg = new IRRegister("w0", 32);
const mem = new IRMemoryRef(reg, 4);
console.log(
  mem.address.bits,
  mem.address.unit,
  mem.sizeUnit,
  new IRMemoryRef().address.bits,
);
const expr = new RegisterExpression(reg);
const literal = new ConstantExpression(new IRConstant(12, 32));
console.log(expr.integer?.bits, literal.integer?.bits);
const fn = new IRFunction("test", 16, TypeInfo.integer(32));
const first = fn.createBlock(16);
fn.addInstruction(new IRInstruction(16, 20, IROpcode.Ret, [reg], expr), 16);
fn.addEdge(16, 16);
console.log(
  first === fn.createBlock(16),
  first.endAddr,
  first.instructions.length,
  first.successors.has(first),
  fn.exitBlocks.size,
);
console.log(expr.toString(), literal.toString(), mem.toString());
const seen: number[] = [];
walkIR(fn, {
  visitInstruction: (inst) => seen.push(inst.addr),
  visitExpression: (e) => seen.push(e.integer?.bits ?? 0),
});
console.log(seen.join(","));
console.log(first.instructions[0].id);
console.log(fn.toString());
