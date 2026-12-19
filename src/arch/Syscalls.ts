import { ArchModel } from "./ArchUtils.ts";
import type { StackArgumentLayout } from "../ir/IRTypes.ts";
import type { SyscallConvention, SyscallInfo } from "../r2/RadareInterface.ts";
import { linuxSocketcall } from "../semantics/LinuxSyscalls.ts";
import { isStm8 } from "../semantics/Stm8.ts";
import { isV850 } from "../semantics/Firmware.ts";

/** Only expand a known multiplexer when its word layout matches the target. */
export function syscallArgumentVector(
  info: SyscallInfo | undefined,
  convention: SyscallConvention | undefined,
  registers: readonly string[],
  selector: number | undefined,
  word: number,
): {
  name: string;
  layout: StackArgumentLayout;
  multiplexer: { name: string; selector: number };
} | undefined {
  if (
    info?.name !== "socketcall" || info.argCount !== 2 ||
    convention?.os !== "linux" || convention.bits !== 32 ||
    word * 8 !== convention.bits || !registers[1] || selector === undefined
  ) return;
  const operation = linuxSocketcall(selector);
  if (!operation) return;
  const [name, count] = operation;
  return {
    name,
    layout: { register: registers[1], offset: 0, stride: word, count },
    multiplexer: { name: info.name, selector },
  };
}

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
