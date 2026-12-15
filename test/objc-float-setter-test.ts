import { objectiveCFloatSetterArgument } from "../src/semantics/ObjectiveCMessage.ts";
import { IRInstruction, IROpcode, IRRegister } from "../src/ir/IR.ts";
const copy = new IRInstruction(
  4,
  8,
  IROpcode.Mov,
  [new IRRegister("v0", 128), new IRRegister("v8", 128)],
  undefined,
  undefined,
  "mov",
);
const call = new IRInstruction(12, 16, IROpcode.Call);
const arg = (selector: string, insts: IRInstruction[]) =>
  objectiveCFloatSetterArgument(selector, insts, call);
if (
  arg("setDouble:forKey:", [copy, call])?.name !== "d8" ||
  arg("setFloat:forKey:", [copy, call])?.name !== "s8"
) throw Error("missing scalar view");
if (
  arg("setObject:forKey:", [copy, call]) ||
  arg("setDouble:forKey:", [
    copy,
    new IRInstruction(8, 12, IROpcode.Call),
    call,
  ])
) throw Error("spurious scalar");
