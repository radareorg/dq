import { isInlineSyscall } from "../src/arch/Syscalls.ts";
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
import {
  isRestoringFirmwareReturn,
  liftFirmwareInstruction,
} from "../src/semantics/Firmware.ts";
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
  const [bytes, expected] of [
    ["40067f00", true], // dispose 0, {r29, lp}, lp
    ["40063f00", true], // dispose 0, {lp}, lp
    ["40065f00", false], // dispose 0, {r29}, lp (lp is not restored)
    ["40066100", false], // dispose 0, {r29, lp}, r1
    ["40066000", false], // dispose without a transfer
    ["7f00", false], // jmp [lp] needs reaching-definition analysis
  ] as const
) {
  if (
    isRestoringFirmwareReturn(arch, { bytes, size: bytes.length / 2 }) !==
      expected
  ) throw Error(`incorrect DISPOSE restoration proof: ${bytes}`);
  if (
    isRestoringFirmwareReturn(ArchModel.fromRegisterProfile(), {
      bytes,
      size: 4,
    })
  ) throw Error("foreign DISPOSE bytes accepted");
}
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

for (let vector = 0; vector < 256; vector++) {
  const word = (0x0160d7e0 | (vector & 31) | ((vector & 224) << 22)) >>> 0;
  const bytes = Array.from(
    { length: 4 },
    (_, i) => ((word >>> (i * 8)) & 255).toString(16).padStart(2, "0"),
  ).join("");
  const effect = liftFirmwareInstruction(arch, { bytes, size: 4, type: "swi" });
  const operand = effect?.operands[0];
  if (
    effect?.operation !== "syscall" || effect.clobbers !== "all" ||
    effect.terminates ||
    !(operand instanceof ConstantExpression) ||
    operand.constant.value !== vector ||
    liftFirmwareInstruction(arch, { bytes, size: 4, type: "invalid" })
  ) {
    throw Error(`firmware SYSCALL vector ${vector} lost`);
  }
}
for (let vector = 0; vector < 32; vector++) {
  const bytes = (0xe0 | vector).toString(16) + "070001";
  const effect = liftFirmwareInstruction(arch, {
    bytes,
    size: 4,
    type: "trap",
  });
  const operand = effect?.operands[0];
  if (
    effect?.operation !== "trap" || !(operand instanceof ConstantExpression) ||
    operand.constant.value !== vector
  ) {
    throw Error(`firmware TRAP vector ${vector} lost`);
  }
}
if (
  isInlineSyscall({ mnemonic: "syscall" }, arch) ||
  !isInlineSyscall({ mnemonic: "syscall" }, ArchModel.fromRegisterProfile())
) {
  throw Error("firmware instruction gate confused with an OS syscall gate");
}
for (
  const [bytes, operation] of [["e0074001", "reti"], ["e0074801", "eiret"], [
    "e0074a01",
    "feret",
  ]]
) {
  const effect = liftFirmwareInstruction(arch, { bytes, size: 4 });
  if (effect?.operation !== operation || !effect.terminates) {
    throw Error(`lost ${operation}`);
  }
}
console.log(
  "PASS all firmware trap/syscall vectors, CPU-gated syscall recovery and terminal interrupt returns",
);
