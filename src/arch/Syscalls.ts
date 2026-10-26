import { ArchModel } from "./ArchUtils.ts";
import { isStm8 } from "../semantics/Stm8.ts";
import { isV850 } from "../semantics/Firmware.ts";
/** Instruction gates with syscall semantics; unrelated software traps stay opaque. */
export function isInlineSyscall(
  inst: { mnemonic?: string; disasm?: string },
  arch?: ArchModel,
): boolean {
  if (arch && (isV850(arch) || isStm8(arch))) return false;
  const text = (inst.disasm || inst.mnemonic || "").trim().toLowerCase();
  return /^(?:syscall|sysenter|svc|swi|scall|ecall|sc)(?:\s|$)/.test(text) ||
    /^int\s+(?:0x80|128)$/.test(text);
}
