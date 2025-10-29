// src/arch/ArchUtils.ts
// Centralize architecture-specific heuristics (register names, sizes, arg lists, aliases).

export const FRAME_ALIASES: Record<string, string[]> = {
  fp: ["x29", "fp"],
  x29: ["x29", "fp"],
  rbp: ["rbp", "bp"],
  bp: ["rbp", "bp"],
};

export const STACK_BASES = new Set(["sp", "x29", "fp", "rbp", "bp", "rsp"]);
export const LINK_REGS = new Set(["lr"]);

export function isStackBase(name: string | undefined): boolean {
  if (!name) return false;
  return STACK_BASES.has(name);
}

export function getFrameAliases(base: string): string[] {
  return FRAME_ALIASES[base] || [base];
}

export function registerSizeFromName(tok: string): number {
  if (!tok || typeof tok !== "string") return 64;
  // x86 family
  if (/^r[0-9]+$/i.test(tok)) return 64;
  if (/^r[A-Za-z]+$/i.test(tok)) return 64; // rax, rdi, rsp, rbp
  if (/^e[A-Za-z]+$/i.test(tok)) return 32; // eax, edi
  if (/^[A-Za-z]x$/.test(tok)) return 16; // ax, bx
  if (tok.length === 2 && (tok.endsWith("l") || tok.endsWith("h"))) return 8; // al, ah

  // ARM family
  if (/^x\d+$/i.test(tok)) return 64;
  if (/^w\d+$/i.test(tok)) return 32;
  if (/^(sp|lr|pc|fp|x29)$/i.test(tok)) return 64;
  if (/^(r\d+|r[abcd]x|e[abcd]x)$/i.test(tok)) return 32;

  // default fallback
  return 64;
}

export function altWidthReg(reg: string): string | undefined {
  if (!reg) return undefined;
  if (/^x\d+$/.test(reg)) return "w" + reg.slice(1);
  if (/^w\d+$/.test(reg)) return "x" + reg.slice(1);
  const map: Record<string, string> = {
    rdi: "edi",
    rsi: "esi",
    rdx: "edx",
    rcx: "ecx",
    r8: "r8d",
    r9: "r9d",
    r10: "r10d",
    r11: "r11d",
    r12: "r12d",
    r13: "r13d",
    r14: "r14d",
    r15: "r15d",
    rax: "eax",
  };
  if (map[reg]) return map[reg];
  // reverse mapping for low registers
  for (const k of Object.keys(map)) {
    if (map[k] === reg) return k;
  }
  return undefined;
}

export function getDefaultArgRegisters(): string[] {
  // Combined conservative default supporting ARM64 and x86-64 order
  return [
    "x0",
    "x1",
    "x2",
    "x3",
    "x4",
    "x5",
    "rdi",
    "rsi",
    "rdx",
    "rcx",
    "r8",
    "r9",
  ];
}

export function isProgramCounterReg(name: string | undefined): boolean {
  if (!name) return false;
  const pc = ["pc", "rip", "eip", "r15"];
  return pc.includes(name);
}

export function isReturnReg(name: string | undefined): boolean {
  if (!name) return false;
  return ["x0", "w0", "r0", "eax", "rax"].includes(name);
}

export function isPrologueOrSpecialReg(name: string | undefined): boolean {
  if (!name) return false;
  return isStackBase(name) || LINK_REGS.has(name) || isReturnReg(name);
}
