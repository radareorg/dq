import { ArchModel } from "../arch/ArchUtils.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  SystemEffectExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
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
  type?: string;
}

/** DISPOSE restores its listed registers before transferring through reg1. */
export function isRestoringFirmwareReturn(
  arch: ArchModel,
  instruction: FirmwareInstruction,
): boolean {
  if (
    !isV850(arch) || instruction.size !== 4 ||
    !/^[\da-f]{8}$/i.test(instruction.bytes ?? "")
  ) return false;
  const word = parseInt(
    instruction.bytes!.match(/../g)!.reverse().join(""),
    16,
  );
  // Format XIII: DISPOSE with reg1=lp and lp present in list12 (bit 21).
  return (word & 0x001fffc0) === 0x001f0640 && (word & 0x00200000) !== 0;
}

/** V850 JMP clears address bit zero; it does not update the link register. */
export function normalizeFirmwareJumpTarget(
  arch: ArchModel,
  instruction: FirmwareInstruction,
  target: IRExpression,
): IRExpression {
  const bytes = instruction.bytes;
  if (
    isV850(arch) && instruction.size === 2 && /^[\da-f]{4}$/i.test(bytes ?? "")
  ) {
    const word = parseInt(bytes!.slice(2) + bytes!.slice(0, 2), 16);
    if ((word & 0xffe0) === 0x0060) {
      return new BinaryOpExpression(
        "&",
        target,
        new ConstantExpression(new IRConstant(0xfffffffe, 32)),
        integerSemantics(32),
      );
    }
  }
  return target;
}

/** Match exact encodings, independently of disassembly aliases and ESIL. */
export function liftFirmwareInstruction(
  arch: ArchModel,
  instruction: FirmwareInstruction,
): SystemEffectExpression | undefined {
  if (/^(?:ill|invalid|unk|unknown|null)$/.test(instruction.type ?? "")) return;
  const bytes = instruction.bytes?.toLowerCase();
  if (!bytes || bytes.length !== (instruction.size ?? 0) * 2) return;
  const vector = (value: number, bits: number) =>
    new ConstantExpression(
      new IRConstant(value, bits, TypeInfo.integer(bits, false)),
    );
  if (isV850(arch)) {
    const returns = {
      e0074001: "reti",
      e0074801: "eiret",
      e0074a01: "feret",
    } as const;
    const operation = returns[bytes as keyof typeof returns];
    if (operation) return new SystemEffectExpression("v850", operation, "all");
    if (/^[\da-f]{8}$/.test(bytes)) {
      const word = parseInt(bytes.match(/../g)!.reverse().join(""), 16);
      if ((word & 0xffffffe0) === 0x010007e0) {
        return new SystemEffectExpression("v850", "trap", "all", [
          vector(word & 31, 5),
        ]);
      }
      if (((word & 0xc7ffffe0) >>> 0) === 0x0160d7e0) {
        return new SystemEffectExpression("v850", "syscall", "all", [
          vector((word & 31) | ((word >>> 22) & 224), 8),
        ]);
      }
    }
    if (bytes === "e0076001") {
      return new SystemEffectExpression("v850", "irq-disable", ["psw", "id"]);
    }
    if (bytes === "e0876001") {
      return new SystemEffectExpression("v850", "irq-enable", ["psw", "id"]);
    }
  } else if (isStm8(arch)) {
    if (bytes === "80") {
      return new SystemEffectExpression("stm8", "iret", "all");
    }
    if (bytes === "83") {
      return new SystemEffectExpression("stm8", "trap", "all");
    }
    if (bytes === "9b") {
      return new SystemEffectExpression("stm8", "irq-disable", ["cc"]);
    }
    if (bytes === "9a") {
      return new SystemEffectExpression("stm8", "irq-enable", ["cc"]);
    }
  }
}
