/** Instruction gates with syscall semantics; unrelated software traps stay opaque. */
export function isInlineSyscall(
  inst: { mnemonic?: string; disasm?: string },
): boolean {
  const text = (inst.disasm || inst.mnemonic || "").trim().toLowerCase();
  return /^(?:syscall|sysenter|svc|swi|scall|ecall|sc)(?:\s|$)/.test(text) ||
    /^int\s+(?:0x80|128)$/.test(text);
}
