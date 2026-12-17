import { Structurer } from "../src/analysis/Structurer.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import {
  AssignExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");

// The branch uses the result of CMP before MOV advances the counter.
const fn = new IRFunction("count", 0x1000, TypeInfo.integer(32));
const loop = fn.createBlock(0x1000);
const done = fn.createBlock(0x100c);
const counter = new IRRegister("eax", 32);
const next = new IRRegister("ecx", 32);
const compare = new IRInstruction(0x1000, 0x1004, IROpcode.Cmp, [
  counter,
  new IRConstant(3, 32),
]);
compare.mnemonic = "cmp";
loop.addInstruction(compare);
const advance = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [counter, next],
  new AssignExpression(
    new RegisterExpression(counter),
    new RegisterExpression(next),
  ),
);
advance.mnemonic = "mov";
loop.addInstruction(advance);
const branch = new IRInstruction(0x1008, 0x100c, IROpcode.CJmp, [
  new IRConstant(loop.addr, 64),
]);
Object.assign(branch, {
  mnemonic: "ja",
  condCode: "a",
  jump: loop.addr,
  fail: done.addr,
});
loop.addInstruction(branch);
loop.addSuccessor(loop);
loop.addSuccessor(done);
done.addInstruction(new IRInstruction(done.addr, done.addr + 4, IROpcode.Ret));
const structurer = new Structurer(undefined, { sourceLanguage: "c" });
function render(enabled: boolean) {
  GlobalConfig.set("recompile", enabled);
  return new CCodeGenerator().generateFunction(structurer.structure(fn));
}
const plain = render(false);
const first = render(true);
const second = render(true);
const restored = render(false);
if (
  !first.includes("predicate_") || first !== second || restored !== plain ||
  branch.sourceCondition || compare.sourceStatement
) {
  throw Error(
    `Reusing the same IR changed the captured comparison\n${plain}\n${first}\n${second}\n${restored}`,
  );
}
advance.setsFlags = true;
if (render(true).includes("predicate_")) {
  throw Error("A flag write must invalidate the old comparison");
}
console.log(
  "PASS recompiling C captures the old counter only for the current function render",
);
