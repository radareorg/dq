import { ArchModel } from "../arch/ArchUtils.ts";
import { SystemEffectExpression } from "../ir/IR.ts";
import { isStm8 } from "./Stm8.ts";

/** Register identities also work for firmware without a binary header. */
export function isV850(arch: ArchModel): boolean {
  return arch.registerBitWidth("r0") === 32 &&
    arch.registerBitWidth("lp") === 32 &&
    arch.isRegister("eipc") && arch.isRegister("eipsw") &&
    arch.isRegister("psw") && arch.isRegister("tp");
}

export interface FirmwareInstruction {
  bytes?: string;
  size?: number;
}

/** Match exact encodings, independently of disassembly aliases and ESIL. */
export function liftFirmwareInstruction(
  arch: ArchModel,
  instruction: FirmwareInstruction,
): SystemEffectExpression | undefined {
  const bytes = instruction.bytes?.toLowerCase();
  if (!bytes || bytes.length !== (instruction.size ?? 0) * 2) return;
  if (isV850(arch)) {
    if (bytes === "e0076001") {
      return new SystemEffectExpression("v850", "irq-disable", ["psw", "id"]);
    }
    if (bytes === "e0876001") {
      return new SystemEffectExpression("v850", "irq-enable", ["psw", "id"]);
    }
  } else if (isStm8(arch)) {
    if (bytes === "9b") {
      return new SystemEffectExpression("stm8", "irq-disable", ["cc"]);
    }
    if (bytes === "9a") {
      return new SystemEffectExpression("stm8", "irq-enable", ["cc"]);
    }
  }
}
