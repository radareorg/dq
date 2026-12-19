// src/arch/Instructions.ts
// Centralize instruction-mnemonic knowledge (x86, ARM/AArch64, MIPS).
// Everything that classifies a mnemonic or maps it to IR belongs here, the
// same way ArchUtils owns register knowledge. Prefer r2's structured op
// facts (type, opex, cond) when present; these tables are the fallback for
// plain mnemonic text.

import {
  AssignExpression,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryReference,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

/** Mapping from instruction mnemonic to our coarse IR opcodes. */
const OPCODE_MAP: Record<string, IROpcode> = {
  // Data movement
  mov: IROpcode.Assign,
  movabs: IROpcode.Assign,
  movsx: IROpcode.Assign,
  movsxd: IROpcode.Assign,
  movzx: IROpcode.Assign,
  cdqe: IROpcode.Assign,
  cwde: IROpcode.Assign,
  lea: IROpcode.Assign,
  ldr: IROpcode.Assign,
  ldrb: IROpcode.Assign,
  ldrh: IROpcode.Assign,
  ldrsw: IROpcode.Assign,
  ldrd: IROpcode.Assign,
  str: IROpcode.Assign,
  strb: IROpcode.Assign,
  strh: IROpcode.Assign,
  strd: IROpcode.Assign,

  // Arithmetic
  add: IROpcode.Add,
  sub: IROpcode.Sub,
  mul: IROpcode.Mul,
  smull: IROpcode.Mul,
  umull: IROpcode.Mul,
  sdiv: IROpcode.Div,
  udiv: IROpcode.Div,
  mod: IROpcode.Mod,

  // Bitwise
  and: IROpcode.And,
  orr: IROpcode.Or,
  eor: IROpcode.Xor,
  bic: IROpcode.And,
  lsl: IROpcode.Shl,
  lsr: IROpcode.Shr,
  asr: IROpcode.Shr,

  // Comparison
  cmp: IROpcode.Cmp,
  cmn: IROpcode.Cmp,
  tst: IROpcode.Cmp,
  teq: IROpcode.Cmp,
  test: IROpcode.Cmp,
  fcmp: IROpcode.Cmp,
  fcmpe: IROpcode.Cmp,

  // Conditional move
  csel: IROpcode.Cmov,
  csinc: IROpcode.Cmov,
  csinv: IROpcode.Cmov,
  csneg: IROpcode.Cmov,
  cset: IROpcode.Cmov,
  cinc: IROpcode.Cmov,
  cinv: IROpcode.Cmov,
  cneg: IROpcode.Cmov,
  fcsel: IROpcode.Cmov,

  // Control flow
  b: IROpcode.Jmp,
  jmp: IROpcode.Jmp,
  bl: IROpcode.Call,
  blr: IROpcode.Call,
  call: IROpcode.Call,
  jal: IROpcode.Call,
  jalr: IROpcode.Call,
  jsr: IROpcode.Call,
  br: IROpcode.Jmp,
  ret: IROpcode.Ret,
  beq: IROpcode.CJmp,
  bne: IROpcode.CJmp,
  bvs: IROpcode.CJmp,
  bvc: IROpcode.CJmp,
  bhs: IROpcode.CJmp,
  bhi: IROpcode.CJmp,
  bls: IROpcode.CJmp,
  blo: IROpcode.CJmp,
  bgt: IROpcode.CJmp,
  bge: IROpcode.CJmp,
  blt: IROpcode.CJmp,
  ble: IROpcode.CJmp,
  cbz: IROpcode.CJmp,
  cbnz: IROpcode.CJmp,
  tbz: IROpcode.CJmp,
  tbnz: IROpcode.CJmp,
  // x86 conditional jumps
  je: IROpcode.CJmp,
  jne: IROpcode.CJmp,
  jz: IROpcode.CJmp,
  jnz: IROpcode.CJmp,
  ja: IROpcode.CJmp,
  jae: IROpcode.CJmp,
  jb: IROpcode.CJmp,
  jbe: IROpcode.CJmp,
  jg: IROpcode.CJmp,
  jge: IROpcode.CJmp,
  jl: IROpcode.CJmp,
  jle: IROpcode.CJmp,
};

// ARM condition codes, for classifying "b.<cc>" branches after dot removal.
const ARM_CONDITION_CODES = new Set([
  "eq",
  "ne",
  "cs",
  "cc",
  "hs",
  "lo",
  "mi",
  "pl",
  "vs",
  "vc",
  "hi",
  "ls",
  "ge",
  "lt",
  "gt",
  "le",
  "al",
]);

const COMPARE_BRANCHES = new Set([
  "cbz",
  "cbnz",
  "tbz",
  "tbnz",
  // Dalvik if-test and if-testz families carry their operands inline.
  "if-eq",
  "if-ne",
  "if-lt",
  "if-ge",
  "if-gt",
  "if-le",
  "if-eqz",
  "if-nez",
  "if-ltz",
  "if-gez",
  "if-gtz",
  "if-lez",
]);
const BREAKPOINTS = new Set(["int3", "brk", "udf", "ud2"]);

/** Lowercase and strip ARM predication dots ("b.eq" -> "beq"). */
export function normalizeMnemonic(mnemonic: string): string {
  return mnemonic.split(".").join("").toLowerCase();
}

/**
 * First token of an r2 op's mnemonic/opcode/disasm text, lowercased.
 * The shared accessor for CFG-level op JSON that may lack a mnemonic field.
 */
export function extractMnemonic(
  op?: { mnemonic?: string; opcode?: string; disasm?: string } | null,
): string {
  return String(op?.mnemonic || op?.opcode || op?.disasm || "")
    .split(/\s+/)[0]
    .toLowerCase();
}

/** Map a mnemonic to a coarse IR opcode (Invalid when unknown). */
export function mnemonicToIROpcode(mnemonic: string): IROpcode {
  const norm = normalizeMnemonic(mnemonic);
  const mapped = OPCODE_MAP[norm];
  if (mapped !== undefined) return mapped;
  if (norm.startsWith("cmov")) return IROpcode.Cmov;
  if (norm.startsWith("mov")) return IROpcode.Assign;
  return IROpcode.Invalid;
}

export function isCallMnemonic(mnemonic: string): boolean {
  return OPCODE_MAP[normalizeMnemonic(mnemonic)] === IROpcode.Call;
}

export function isUnconditionalBranchMnemonic(mnemonic: string): boolean {
  return OPCODE_MAP[normalizeMnemonic(mnemonic)] === IROpcode.Jmp;
}

export function isConditionalBranchMnemonic(mnemonic: string): boolean {
  const norm = normalizeMnemonic(mnemonic);
  if (OPCODE_MAP[norm] === IROpcode.CJmp) return true;
  // x86 j<cc> catch-all (jo, jns, jp, ...) minus jmp and the MIPS calls.
  if (/^j[a-z]{1,3}$/.test(norm) && OPCODE_MAP[norm] === undefined) return true;
  // ARM b.<cc> after dot removal.
  return norm.startsWith("b") && ARM_CONDITION_CODES.has(norm.slice(1));
}

export function isBranchMnemonic(mnemonic: string): boolean {
  return isUnconditionalBranchMnemonic(mnemonic) ||
    isConditionalBranchMnemonic(mnemonic);
}

/** cbz/cbnz/tbz/tbnz: branches carrying their own compare. */
export function isCompareBranchMnemonic(mnemonic: string): boolean {
  return COMPARE_BRANCHES.has(normalizeMnemonic(mnemonic));
}

/** An op after which control never falls through (return or branch). */
export function isTerminatorMnemonic(mnemonic: string): boolean {
  const norm = normalizeMnemonic(mnemonic);
  return norm === "ret" || norm === "retn" || isBranchMnemonic(mnemonic);
}

/** Address computation without memory access (x86 lea). */
export function isLeaMnemonic(mnemonic: string): boolean {
  return normalizeMnemonic(mnemonic) === "lea";
}

/** A missing lift can still describe a unary update with a known amount. */
export function implicitUnitStep(
  inst: IRInstruction,
): BinaryOperator | undefined {
  if (inst.expr || inst.exprs?.length || inst.operands.length !== 1) return;
  const dst = inst.operands[0];
  if (
    inst.operandSource === "text" && dst instanceof IRRegister &&
    dst.name.includes("[")
  ) return;
  switch (inst.mnemonic) {
    case "inc":
      return BinaryOperator.Add;
    case "dec":
      return BinaryOperator.Sub;
  }
}

/** A decoded memory operand used as an address, without reading its contents. */
export function addressOperand(inst: IRInstruction): IRMemoryRef | undefined {
  if (inst.opType !== "lea" && !isLeaMnemonic(inst.mnemonic ?? "")) return;
  const memory = inst.operands.find((op) => op instanceof IRMemoryRef);
  if (memory instanceof IRMemoryRef) return memory;
  if (inst.expr instanceof AssignExpression) {
    return memoryReference(inst.expr.src);
  }
}

/** Explicit load mnemonics (ARM ldr family; x86 loads are plain mov). */
export function isLoadMnemonic(mnemonic: string): boolean {
  const norm = normalizeMnemonic(mnemonic);
  return norm.startsWith("ldr") || norm === "ldp" ||
    ["lw", "lh", "lb", "lhu", "lbu", "ld"].includes(norm);
}

/** Explicit store mnemonics (ARM str family; x86 stores are plain mov). */
export function isStoreMnemonic(mnemonic: string): boolean {
  const norm = normalizeMnemonic(mnemonic);
  return norm.startsWith("str") || norm === "stp" ||
    ["sw", "sh", "sb", "sd"].includes(norm);
}

export function isShiftMnemonic(mnemonic: string): boolean {
  return ["lsl", "lsr", "asr", "ror", "shl", "shr", "sar"]
    .includes(normalizeMnemonic(mnemonic));
}

export function isBreakpointMnemonic(mnemonic: string): boolean {
  return BREAKPOINTS.has(normalizeMnemonic(mnemonic));
}

/**
 * Map a condition code (bare cc, x86 j<cc>, or ARM b<cc> spelling) to the
 * comparison operator it tests. Unsigned and signed variants intentionally
 * collapse to the same operator; signedness is recovered from operand types.
 */
export function conditionCodeToOperator(
  code: string,
): BinaryOperator | undefined {
  const opMap: Record<string, BinaryOperator> = {
    eq: BinaryOperator.Eq,
    z: BinaryOperator.Eq,
    je: BinaryOperator.Eq,
    jz: BinaryOperator.Eq,
    beq: BinaryOperator.Eq,
    ne: BinaryOperator.Ne,
    nz: BinaryOperator.Ne,
    jne: BinaryOperator.Ne,
    jnz: BinaryOperator.Ne,
    bne: BinaryOperator.Ne,
    gt: BinaryOperator.Gt,
    jg: BinaryOperator.Gt,
    bgt: BinaryOperator.Gt,
    hi: BinaryOperator.Gt,
    ja: BinaryOperator.Gt,
    bhi: BinaryOperator.Gt,
    ge: BinaryOperator.Ge,
    jge: BinaryOperator.Ge,
    bge: BinaryOperator.Ge,
    hs: BinaryOperator.Ge,
    cs: BinaryOperator.Ge,
    jae: BinaryOperator.Ge,
    bhs: BinaryOperator.Ge,
    lt: BinaryOperator.Lt,
    jl: BinaryOperator.Lt,
    blt: BinaryOperator.Lt,
    lo: BinaryOperator.Lt,
    cc: BinaryOperator.Lt,
    jb: BinaryOperator.Lt,
    blo: BinaryOperator.Lt,
    le: BinaryOperator.Le,
    jle: BinaryOperator.Le,
    ble: BinaryOperator.Le,
    ls: BinaryOperator.Le,
    jbe: BinaryOperator.Le,
    bls: BinaryOperator.Le,
    // x86 suffixes (cmovcc/setcc): unsigned a/b, signed g/l, and negations.
    e: BinaryOperator.Eq,
    a: BinaryOperator.Gt,
    nbe: BinaryOperator.Gt,
    g: BinaryOperator.Gt,
    nle: BinaryOperator.Gt,
    ae: BinaryOperator.Ge,
    nb: BinaryOperator.Ge,
    nc: BinaryOperator.Ge,
    nl: BinaryOperator.Ge,
    b: BinaryOperator.Lt,
    nae: BinaryOperator.Lt,
    c: BinaryOperator.Lt,
    l: BinaryOperator.Lt,
    nge: BinaryOperator.Lt,
    be: BinaryOperator.Le,
    na: BinaryOperator.Le,
    ng: BinaryOperator.Le,
    // Sign flag after `cmp a, b` / `test r, r`: negative means a < b.
    s: BinaryOperator.Lt,
    js: BinaryOperator.Lt,
    mi: BinaryOperator.Lt,
    ns: BinaryOperator.Ge,
    jns: BinaryOperator.Ge,
    pl: BinaryOperator.Ge,
  };
  return opMap[normalizeMnemonic(code)];
}
