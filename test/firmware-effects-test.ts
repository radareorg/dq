import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionHasStateBarrier,
  instructionHasUnknownEffect,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  SystemEffectExpression,
} from "../src/ir/IR.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { liftFirmwareInstruction } from "../src/semantics/Firmware.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "R0", reg: "r1" }],
  reg_info: ["pc", "r0", "r1", "lp", "tp", "eipc", "eipsw", "psw", "id"]
    .map((name, index) => ({
      name,
      size: 32,
      offset: index * 32,
      type_str: "gpr",
    })),
});
for (
  const [bytes, operation] of [
    ["e0076001", "irq-disable"],
    ["e0876001", "irq-enable"],
  ] as const
) {
  const effect = liftFirmwareInstruction(arch, { bytes, size: 4 });
  if (effect?.operation !== operation) throw Error(`missing V850 ${operation}`);
  const instruction = new IRInstruction(4, 8, IROpcode.Assign, [], effect);
  if (
    !instructionHasStateBarrier(instruction) ||
    instructionHasUnknownEffect(instruction)
  ) {
    throw Error("known IRQ operation confused with failed lifting");
  }
  if (liftFirmwareInstruction(arch, { bytes, size: 2 })) {
    throw Error("truncated instruction accepted");
  }
  if (
    liftFirmwareInstruction(ArchModel.fromRegisterProfile(), { bytes, size: 4 })
  ) {
    throw Error("foreign bytes recognized as V850");
  }
}
const fn = new IRFunction("irq_state", 0);
const block = fn.createBlock(0);
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 32));
const assignment = (addr: number, name: string, value: number) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      reg(name),
      new ConstantExpression(new IRConstant(value, 32)),
    ),
  );
block.instructions.push(
  assignment(0, "r1", 42),
  assignment(4, "psw", 0),
  new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [],
    new SystemEffectExpression("v850", "irq-disable", ["psw", "id"]),
  ),
  new IRInstruction(12, 16, IROpcode.Ret),
);
const snapshots = new ReachingDefsPass(arch).analyze(fn);
const after = snapshots.get(12);
if (
  !(after?.regs.get("r1") instanceof ConstantExpression) ||
  after.regs.get("psw") !== null
) {
  throw Error(
    "IRQ control must preserve general registers and invalidate status facts",
  );
}
new ConstPropPass(arch).apply(fn);
new DeadCodeElimPass(arch).apply(fn);
if (
  !block.instructions.some((inst) =>
    inst.expr instanceof SystemEffectExpression
  )
) {
  throw Error("dead-code elimination removed an IRQ operation");
}
console.log(
  "PASS exact IRQ encodings, state barriers and preserved general registers",
);
