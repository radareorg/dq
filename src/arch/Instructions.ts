// src/arch/Instructions.ts
// Centralize instruction-mnemonic knowledge (x86, ARM/AArch64, MIPS).
// Everything that classifies a mnemonic or maps it to IR belongs here, the
// same way ArchUtils owns register knowledge. Prefer r2's structured op
// facts (type, opex, cond) when present; these tables are the fallback for
// plain mnemonic text.

import type { InstructionInfo } from "../r2/RadareInterface.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRExpression,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  isPlainValue,
  memoryBitWidth,
  MemoryExpression,
  memoryReference,
  operandName,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import type { ArchModel } from "./ArchUtils.ts";
import { constantAdjustment, exactInteger } from "../ir/ConstantFolding.ts";
import {
  sameRegisterRead,
  storageBitWidth,
  storageOf,
  storageOverlaps,
} from "../ir/Storage.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// The text form puts the condition after this many data operands.
const SELECT_OPERANDS: Record<string, number> = {
  csel: 3,
  fcsel: 3,
  csinc: 3,
  csinv: 3,
  csneg: 3,
  cinc: 2,
  cinv: 2,
  cneg: 2,
  cset: 1,
};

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

const ZERO_BRANCHES = new Map<string, BinaryOperator>([
  ["cbz", BinaryOperator.Eq],
  ["cbnz", BinaryOperator.Ne],
  ["beqz", BinaryOperator.Eq],
  ["bnez", BinaryOperator.Ne],
]);

/** The taken edge compares the first operand directly with zero. */
export function zeroBranchOperator(mnemonic?: string) {
  return mnemonic ? ZERO_BRANCHES.get(normalizeMnemonic(mnemonic)) : undefined;
}

/** arm64 ccmp/ccmn: how clang encodes short-circuit && and ||. */
export function isConditionalCompare(inst: IRInstruction): boolean {
  const m = normalizeMnemonic(inst.mnemonic || "");
  return m === "ccmp" || m === "ccmn" || m === "fccmp" || m === "fccmpe";
}

// AArch64 Z and N test the stored result. Replaying a load through its
// overwritten base or looking past a call can compare a stale value.
export function armFlagResult(prev: IRInstruction): IRRegister | undefined {
  if (!prev.setsFlags || prev.sourceStatement) return;
  const dst = prev.operands[0];
  if (
    prev.unlifted?.length || instructionHasStateBarrier(prev) ||
    !(prev.expr instanceof AssignExpression) ||
    !(prev.expr.dst instanceof RegisterExpression) ||
    !(prev.expr.src instanceof BinaryOpExpression) ||
    !(dst instanceof IRRegister) || !/^[wx]\d+$/.test(dst.name) ||
    dst.size !== (dst.name[0] === "w" ? 32 : 64) ||
    prev.expr.dst.register.name !== dst.name ||
    instructionExprs(prev).length !== 1 ||
    !((prev.mnemonic === "subs" || prev.mnemonic === "negs") &&
        prev.expr.src.op === BinaryOperator.Sub ||
      prev.mnemonic === "adds" && prev.expr.src.op === BinaryOperator.Add ||
      prev.mnemonic === "ands" && prev.expr.src.op === BinaryOperator.And)
  ) return;
  return dst;
}

// CMN sets the flags for a sum. For a small positive immediate, signed
// ordering and equality are the same as comparing against its negation.
export function cmnThreshold(
  inst: IRInstruction,
  code: string,
): IRConstant | undefined {
  const [lhs, rhs] = inst.operands;
  if (
    !inst.setsFlags ||
    !(inst.mnemonic === "cmn" && inst.operands.length === 2 ||
      inst.mnemonic === "ccmn" && inst.operands.length === 3) ||
    !(lhs instanceof IRRegister) || !(rhs instanceof IRConstant) ||
    !/^(?:eq|ne|lt|ge|gt|le)$/.test(code)
  ) return;
  const n = Number(rhs.value);
  if (!Number.isSafeInteger(n) || n < 0 || n >= 2 ** (lhs.size - 1)) return;
  return new IRConstant(-n, lhs.size);
}

export enum ComparisonKind {
  Integer,
  Floating,
  SignedThreshold,
  CarryThreshold,
  BitTest,
  SignedZeroTest,
  Subtract,
}

/**
 * The two values a flag setter compares: `cmp a, b`, or a subtraction that
 * keeps its result (`subs Rd,Rn,Rm`, x86 `sub a, b`), which sets the flags
 * exactly like the compare of its operands while also overwriting the
 * destination.
 */
const X86_RESULT_FLAGS = new Map<string, BinaryOperator>([
  ["add", BinaryOperator.Add],
  ["inc", BinaryOperator.Add],
  ["and", BinaryOperator.And],
  ["or", BinaryOperator.Or],
  ["xor", BinaryOperator.Xor],
]);

/** The register whose new value defines ZF and SF. SUB and DEC keep their
 * own path because comparing the original operands reads better. */
export function flagResultRegister(
  prev: IRInstruction,
): IRRegister | undefined {
  const arm = armFlagResult(prev);
  if (arm) return arm;
  const op = X86_RESULT_FLAGS.get(prev.mnemonic?.toLowerCase() ?? "");
  const dst = prev.operands[0];
  if (
    !op || !prev.setsFlags || prev.sourceStatement || prev.unlifted?.length ||
    instructionHasStateBarrier(prev) || !(dst instanceof IRRegister) ||
    ![8, 16, 32, 64].includes(dst.size) ||
    !(/^(?:[re]?[abcd]x|[abcd][lh]|[re]?[sd]i|[sd]il|[re]?bp|bpl|r\d+[dwb]?)$/
      .test(dst.name)) ||
    !(prev.expr instanceof AssignExpression) ||
    !(prev.expr.dst instanceof RegisterExpression) ||
    instructionExprs(prev).some((effect) =>
      !(effect instanceof AssignExpression) ||
      !(effect.dst instanceof RegisterExpression)
    )
  ) return;
  return dst;
}

const carryCodes = new Set(["lo", "cc", "hs", "cs"]);

// CMN with a positive constant sets carry at the unsigned wrap point.
// Adding zero never carries and cannot use this transformation.
function additionCarryInputs(inst: IRInstruction) {
  const [left, addend] = inst.operands;
  if (
    !inst.setsFlags || inst.operands.length !== 2 ||
    !(left instanceof IRRegister) || !(addend instanceof IRConstant) ||
    left.size !== 32 && left.size !== 64 || inst.opex?.operands?.[1]?.shift
  ) return;
  const n = exactInteger(addend.value);
  if (n === undefined || n <= 0n || n >= (1n << BigInt(left.size))) return;
  const threshold = BigInt.asUintN(left.size, -n);
  const right = new IRConstant(
    left.size === 32 ? Number(threshold) : threshold,
    left.size,
  );
  return { left, right, kind: ComparisonKind.CarryThreshold };
}

export function selectComparison(
  inst: IRInstruction,
  code = "eq",
): { left: IROperand; right: IROperand; kind: ComparisonKind } | undefined {
  const operands = inst.operands ?? [];
  if (inst.opcode === IROpcode.Cmp) {
    const mnemonic = inst.mnemonic?.toLowerCase();
    if (
      (mnemonic === "fcmp" || mnemonic === "fcmpe") && operands.length >= 2
    ) {
      return {
        left: operands[0],
        right: operands[1],
        kind: ComparisonKind.Floating,
      };
    }
    if (mnemonic === "cmn") {
      if (carryCodes.has(code)) return additionCarryInputs(inst);
      const right = cmnThreshold(inst, code);
      return right
        ? { left: operands[0], right, kind: ComparisonKind.SignedThreshold }
        : undefined;
    }
    if (mnemonic === "tst" || mnemonic === "test") {
      const [left, right] = operands;
      if (!left || !right) return;
      return {
        left,
        right,
        kind: mnemonic === "test" &&
            left instanceof IRRegister && right instanceof IRRegister &&
            sameRegisterRead(left, right)
          ? ComparisonKind.SignedZeroTest
          : ComparisonKind.BitTest,
      };
    }
    if (mnemonic && mnemonic !== "cmp") return;
    const pair = flagComparison(inst);
    return pair &&
      { left: pair[0], right: pair[1], kind: ComparisonKind.Integer };
  }
  if (
    inst.setsFlags && inst.expr instanceof AssignExpression &&
    inst.expr.src instanceof BinaryOpExpression &&
    inst.expr.src.op === BinaryOperator.Sub && operands.length >= 2
  ) {
    const three = operands.length >= 3;
    if (inst.mnemonic === "negs") {
      return {
        left: new IRConstant(
          0,
          inst.expr.dst instanceof RegisterExpression
            ? inst.expr.dst.register.size
            : 64,
        ),
        right: operands[1],
        kind: ComparisonKind.Subtract,
      };
    }
    return {
      left: three ? operands[1] : operands[0],
      right: three ? operands[2] : operands[1],
      kind: ComparisonKind.Subtract,
    };
  }
  return undefined;
}

/** Reduce a plain integer comparison to the inputs that determine its
 * flags. A self-test compares a single register view with zero. ARM TST
 * can leave V unchanged, so rely only on its sign and zero bits. */
export function integerFlagInputs(inst: IRInstruction): {
  left: IROperand;
  right: IROperand;
  kind: ComparisonKind;
  mask?: BinaryOpExpression;
} | undefined {
  if (
    inst.opcode !== IROpcode.Cmp || inst.operands.length !== 2 ||
    inst.opex?.operands?.[1]?.shift
  ) return;
  if (inst.mnemonic?.toLowerCase() === "cmn") return additionCarryInputs(inst);
  const pair = selectComparison(inst);
  if (!pair) return;
  const { left, right, kind } = pair;
  if (kind === ComparisonKind.Integer) return { left, right, kind };
  if (
    kind !== ComparisonKind.SignedZeroTest && kind !== ComparisonKind.BitTest
  ) return;
  if (
    left instanceof IRRegister && right instanceof IRRegister &&
    sameRegisterRead(left, right)
  ) {
    return { left, right: new IRConstant(0, left.size), kind };
  }
  if (
    !inst.flagResult && left instanceof IRRegister &&
    (right instanceof IRConstant || right instanceof IRRegister)
  ) {
    const mask = new BinaryOpExpression(
      BinaryOperator.And,
      new RegisterExpression(left),
      right instanceof IRConstant
        ? new ConstantExpression(right)
        : new RegisterExpression(right),
    );
    return { left, right, mask, kind };
  }
  // The lifted AND determines both the sampled bits and the address of
  // a memory input. Preserve the mask when the two reads differ.
  const [mask, zero] = flagComparison(inst) ?? [];
  if (
    mask instanceof BinaryOpExpression && mask.op === BinaryOperator.And &&
    !mask.floating && zero instanceof IRConstant &&
    exactInteger(zero.value) === 0n
  ) {
    return {
      left: comparisonValue(mask.left),
      right: comparisonValue(mask.right),
      mask,
      kind,
    };
  }
}

/** Decode the operands actually compared by a flag-only instruction.
 * ESIL often writes a bit test as (a & b) - 0. Only equal reads of
 * the same register view allow replacing the AND with a single read. */
export function flagComparison(
  inst: IRInstruction,
): [IROperand, IROperand] | undefined {
  if (inst.opcode !== IROpcode.Cmp) return;
  const result = inst.flagResult;
  if (result) {
    if (!(result instanceof BinaryOpExpression) || result.floating) return;
    if (result.op === BinaryOperator.Sub) {
      return [comparisonValue(result.left), comparisonValue(result.right)];
    }
    if (result.op === BinaryOperator.And) {
      return [
        comparisonValue(result),
        new IRConstant(0, result.integer?.bits ?? 64),
      ];
    }
    return;
  }
  const [left, right] = inst.operands;
  if (!left || !right) return;
  const mnemonic = normalizeMnemonic(inst.mnemonic ?? "");
  if (mnemonic === "test" || mnemonic === "tst") {
    const a = storageOf(left), b = storageOf(right);
    if (
      inst.operands.length !== 2 || inst.opex?.operands?.[1]?.shift ||
      !(a instanceof IRRegister && b instanceof IRRegister) ||
      !sameRegisterRead(a, b)
    ) return;
    return [a, new IRConstant(0, a.size)];
  }
  if (!mnemonic || mnemonic === "cmp") return [left, right];
}

function comparisonValue(value: IRExpression): IROperand {
  if (value instanceof RegisterExpression) return value.register;
  if (value instanceof ConstantExpression) return value.constant;
  if (
    value instanceof BinaryOpExpression && value.op === BinaryOperator.And &&
    value.left instanceof RegisterExpression &&
    value.right instanceof RegisterExpression &&
    sameRegisterRead(value.left.register, value.right.register)
  ) {
    return value.left.register;
  }
  return value;
}

const COMPARE_BRANCHES = new Set([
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
for (const name of ZERO_BRANCHES.keys()) {
  OPCODE_MAP[name] = IROpcode.CJmp;
  COMPARE_BRANCHES.add(name);
}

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
  op?: Partial<InstructionInfo> | null,
): string {
  // A slot's display mnemonic cannot classify the whole packet.
  if (op?.opex?.packet !== undefined) return "";
  return String(op?.mnemonic || op?.opcode || op?.disasm || "")
    .split(/\s+/)[0]
    .toLowerCase();
}

export function opcodeFromOperationType(
  opJson: Partial<InstructionInfo>,
): IROpcode | undefined {
  const type = typeof opJson.type === "string" ? opJson.type.toLowerCase() : "";
  switch (type) {
    case "nop":
      // A disabled transfer can still display a branch mnemonic.
      return IROpcode.Nop;
    case "lea":
      return IROpcode.Assign;
    case "call":
    case "rcall":
    case "ucall":
    case "uccall":
    case "ccall":
      return IROpcode.Call;
    case "ret":
      return IROpcode.Ret;
    case "jmp":
    case "rjmp":
    case "ujmp":
      return IROpcode.Jmp;
    case "cjmp":
    case "ucjmp":
      return IROpcode.CJmp;
    case "cmov":
      return IROpcode.Cmov;
    default:
      return undefined;
  }
}

/** Sign extension into a double-width dividend reads the low word
 * unchanged and fills only the high word with copies of its sign bit. */
export function dividendExtension(mnemonic: string | undefined) {
  switch (mnemonic) {
    case "cwd":
      return { bits: 16, low: "ax", high: "dx" };
    case "cdq":
      return { bits: 32, low: "eax", high: "edx" };
    case "cqo":
      return { bits: 64, low: "rax", high: "rdx" };
  }
}

/** Map a mnemonic to a coarse IR opcode (Invalid when unknown). */
export function mnemonicToIROpcode(mnemonic: string): IROpcode {
  const norm = normalizeMnemonic(mnemonic);
  const mapped = OPCODE_MAP[norm];
  if (mapped !== undefined) return mapped;
  if (norm.startsWith("cmov") || typeof SELECT_OPERANDS[norm] === "number") {
    return IROpcode.Cmov;
  }
  if (norm.startsWith("mov")) return IROpcode.Assign;
  return IROpcode.Invalid;
}

/** Structured predicates take precedence over spellings missing from older decoders. */
export function selectConditionCode(inst: IRInstruction): string | undefined {
  const code = inst.condCode?.toLowerCase();
  if (code && code !== "al") return code;
  const name = inst.mnemonic?.toLowerCase() ?? "";
  const suffix = /^(?:cmov|set)([a-z]{1,3})$/.exec(name);
  if (suffix) return suffix[1];
  // ARM writes its condition after the data operands. Don't mistake the
  // last data register for a predicate when the decoder omits that field.
  const index = SELECT_OPERANDS[name];
  if (index === undefined) return;
  const trailing = operandName(
    inst.displayOperands?.[index] ?? inst.operands[index],
  )?.toLowerCase();
  if (
    trailing &&
    (conditionCodeToOperator(trailing) || trailing === "vs" ||
      trailing === "vc")
  ) return trailing;
}

/** Use lifted arms first. Only the original statement may include a load
 * or be followed by other effects of the same instruction. */
export function selectOperands(inst: IRInstruction, atSite = false) {
  if (inst.opcode !== IROpcode.Cmov || inst.unlifted?.length) return;
  const [target, source, other] = inst.operands;
  const dst = target instanceof RegisterExpression ? target.register : target;
  if (!(dst instanceof IRRegister)) return;
  const effects = instructionExprs(inst);
  const [effect] = effects;
  // Only an in-place statement can leave trailing writes for the mapper.
  if (
    effects.length > 1 && !(atSite && effect instanceof AssignExpression &&
      effect.src instanceof ConditionalExpression)
  ) return;
  const writes = (expr: IRExpression): expr is AssignExpression =>
    expr instanceof AssignExpression &&
    expr.dst instanceof RegisterExpression &&
    expr.dst.register.name === dst.name && isPlainValue(expr.src, atSite);

  if (effect instanceof ConditionalEffectExpression) {
    const { whenTrue, whenFalse } = effect;
    if (
      !isPlainValue(effect.condition, atSite) ||
      whenTrue.length !== 1 || !writes(whenTrue[0]) ||
      whenFalse.length > 1 || !whenFalse.every(writes)
    ) return;
    return {
      dst,
      whenTrue: whenTrue[0].src,
      whenFalse: whenFalse.length ? whenFalse[0].src : dst,
    };
  }
  if (effect && !writes(effect)) return;
  if (effect?.src instanceof ConditionalExpression) {
    const { whenTrue, whenFalse } = effect.src;
    return { dst, whenTrue, whenFalse };
  }

  const name = inst.mnemonic?.toLowerCase() ?? "";
  if (/^set[a-z]+$/.test(name)) {
    const signed = /^(?:l|lt|nge|le|ng|g|gt|nle|ge|nl)$/.test(name.slice(3));
    return {
      dst,
      whenTrue: new IRConstant(1, dst.size),
      whenFalse: new IRConstant(0, dst.size),
      signed,
    };
  }
  // An arithmetic select changes an arm. Its bare operands cannot express that.
  if (
    SELECT_OPERANDS[name] && (!other || name !== "csel" && name !== "fcsel")
  ) return;
  if (
    !source ||
    !isPlainValue(source, atSite) || other && !isPlainValue(other, atSite)
  ) return;
  return { dst, whenTrue: source, whenFalse: other ?? dst };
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

/** Branches carrying their own comparison. */
export function isCompareBranchMnemonic(mnemonic: string): boolean {
  return COMPARE_BRANCHES.has(normalizeMnemonic(mnemonic));
}

/** An op after which control never falls through (return or branch). */
export function isTerminatorMnemonic(mnemonic: string): boolean {
  const norm = normalizeMnemonic(mnemonic);
  return norm === "ret" || norm === "retn" || isBranchMnemonic(mnemonic);
}

/** Address computation without memory access (x86 lea). */
export function isAddressCalculation(inst: IRInstruction): boolean {
  return inst.opType === "lea" ||
    normalizeMnemonic(inst.mnemonic ?? "") === "lea";
}

/** Straight-line assignments for decoders without ESIL. Accept only
 * unmodified moves, fixed displacements and non-updating slot accesses. */
export function fixedAssignments(inst: IRInstruction): AssignExpression[] {
  const [dst, src, amount] = inst.operands;
  if (
    inst.condCode || !(dst instanceof IRRegister) ||
    inst.opex?.operands?.some((operand) => operand.shift)
  ) return [];
  const out = new RegisterExpression(dst);
  if ((inst.opType ?? inst.mnemonic) === "mov" && inst.operands.length === 2) {
    if (src instanceof IRRegister) {
      return [new AssignExpression(out, new RegisterExpression(src))];
    }
    if (src instanceof IRConstant) {
      return [new AssignExpression(out, new ConstantExpression(src))];
    }
  }
  if (
    (inst.opcode === IROpcode.Add || inst.opcode === IROpcode.Sub) &&
    inst.operands.length === 3 && src instanceof IRRegister &&
    amount instanceof IRConstant
  ) {
    return [
      new AssignExpression(
        out,
        new BinaryOpExpression(
          inst.opcode === IROpcode.Add
            ? BinaryOperator.Add
            : BinaryOperator.Sub,
          new RegisterExpression(src),
          new ConstantExpression(amount),
        ),
      ),
    ];
  }
  const pair = inst.mnemonic === "stp" || inst.mnemonic === "ldp";
  const store = inst.mnemonic === "stp" || inst.mnemonic === "str";
  if (!store && inst.mnemonic !== "ldr" && inst.mnemonic !== "ldp") return [];
  const ref = pair ? amount : src;
  if (
    !(ref instanceof IRMemoryRef) || !hasFixedBaseOffset(ref) ||
    ref.size !== undefined && memoryBitWidth(ref) !== dst.size ||
    inst.operands.length !== (pair ? 3 : 2) ||
    pair && (!(src instanceof IRRegister) || src.size !== dst.size) ||
    inst.disasm?.includes("!")
  ) return [];
  const access = (reg: IRRegister, offset: number) => {
    const slot = new MemoryExpression(
      new IRMemoryRef(ref.base, offset, undefined, 1, reg.size),
    );
    const value = new RegisterExpression(reg);
    return store
      ? new AssignExpression(slot, value)
      : new AssignExpression(value, slot);
  };
  const effects = [access(dst, ref.offset)];
  if (pair && src instanceof IRRegister) {
    effects.push(access(src, ref.offset + dst.size / 8));
  }
  return effects;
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

/** ARM literal loads carry an exact pool address. Other PC-relative loads
 * may reference mutable globals. */
export function literalPoolAddress(
  op: InstructionInfo,
  arch: ArchModel,
): number | undefined {
  if (
    typeof op.ptr === "number" &&
    op.opex?.operands?.some((operand) =>
      operand.type === "mem" && arch.isProgramCounter(operand.base)
    ) &&
    arch.arm.literalPool
  ) return op.ptr;
}

export function branchRegister(
  inst: IRInstruction,
  arch: ArchModel,
): IRRegister | undefined {
  const [reg] = inst.operands;
  if (
    inst.operands.length === 1 && reg instanceof IRRegister &&
    (inst.opType === "rjmp" ||
      /^(?:br|bx|jr|jmp)$/.test(inst.mnemonic ?? "")) &&
    arch.isRegister(reg.name)
  ) return reg;
}

/** A decoded memory operand used as an address, without reading its contents. */
export function addressOperand(inst: IRInstruction): IRMemoryRef | undefined {
  if (!isAddressCalculation(inst)) return;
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

// Keep the operator and its interpretation together across ISA aliases.
// The sign bit alone is not a signed ordering when subtraction overflows.
type ConditionKind = "zero" | "signed" | "unsigned" | "sign";
const conditions = new Map<
  string,
  { readonly op: BinaryOperator; readonly kind: ConditionKind }
>();
function aliases(op: BinaryOperator, kind: ConditionKind, codes: string) {
  const fact = { op, kind };
  for (const code of codes.split(" ")) conditions.set(code, fact);
}
aliases(BinaryOperator.Eq, "zero", "eq z je jz beq e");
aliases(BinaryOperator.Ne, "zero", "ne nz jne jnz bne");
aliases(BinaryOperator.Gt, "signed", "gt jg bgt g nle");
aliases(BinaryOperator.Ge, "signed", "ge jge bge nl");
aliases(BinaryOperator.Lt, "signed", "lt jl blt l nge");
aliases(BinaryOperator.Le, "signed", "le jle ble ng");
aliases(BinaryOperator.Gt, "unsigned", "hi ja bhi a nbe");
aliases(BinaryOperator.Ge, "unsigned", "hs cs jae bhs ae nb nc");
aliases(BinaryOperator.Lt, "unsigned", "lo cc jb blo b nae c");
aliases(BinaryOperator.Le, "unsigned", "ls jbe bls be na");
aliases(BinaryOperator.Lt, "sign", "s js mi");
aliases(BinaryOperator.Ge, "sign", "ns jns pl");

/** Canonical condition for an instruction, including direct branches
 * whose operands supply a predicate independently of the flag register. */
export function instructionConditionCode(
  inst: IRInstruction,
): string | undefined {
  if (inst.explicitPredicate) return;
  if (inst.opcode === IROpcode.Cmov) return selectConditionCode(inst);
  const mnemonic = normalizeMnemonic(inst.mnemonic ?? "");
  if (mnemonic.startsWith("b") && ARM_CONDITION_CODES.has(mnemonic.slice(1))) {
    return mnemonic.slice(1);
  }
  if (isCompareBranchMnemonic(mnemonic) || conditionCodeFact(mnemonic)) {
    return mnemonic;
  }
  return inst.condCode?.toLowerCase() || undefined;
}

// Some lifted transfers have an explicit flag read but no mnemonic.
function liftedZeroTest(inst: IRInstruction) {
  if (inst.mnemonic || !(inst.expr instanceof ConditionalEffectExpression)) {
    return;
  }
  const c = inst.expr.condition;
  const inverse = c instanceof UnaryOpExpression && c.op === "!";
  const flag = inverse ? c.operand : c;
  if (flag instanceof RegisterExpression && flag.register.name === "zf") {
    return inverse ? "ne" : "eq";
  }
}

/** A branch with its own inputs must never inherit earlier flags. */
export function flagCondition(
  inst: IRInstruction,
  inputs: { kind: ComparisonKind },
) {
  if (
    inst.explicitPredicate || inst.branchPredicate || inst.sourceCondition ||
    inst.setsFlags
  ) return;
  if (inst.opcode === IROpcode.CJmp) {
    if (
      inst.operands.length > 1 || isCompareBranchMnemonic(inst.mnemonic ?? "")
    ) return;
  } else if (!selectOperands(inst, true)) return;
  const code = instructionConditionCode(inst) ?? liftedZeroTest(inst);
  if (!code) return;
  const fact = conditionCodeFact(code);
  if (
    !fact ||
    inputs.kind === ComparisonKind.BitTest && fact.kind !== "zero" &&
      fact.kind !== "sign" ||
    inputs.kind === ComparisonKind.CarryThreshold &&
      !carryCodes.has(code)
  ) return;
  return { code, ...fact };
}

export function conditionCodeFact(code: string) {
  return conditions.get(normalizeMnemonic(code));
}

export function conditionCodeToOperator(code: string) {
  return conditionCodeFact(code)?.op;
}

/** MIPS32 and RV32 use only the low five bits of a register shift count.
 * Some backends also leave NOT and SLTU without ESIL. */
export function mipsRiscV32Esil(op: InstructionInfo, arch: ArchModel) {
  if (op.size !== 4 || op.opex?.packet || op.opex?.simt) return;
  if (op.esil) {
    if (
      /^(?:sll|srl|sra)\s/.test(op.opcode ?? "") &&
      /^\w+,\w+,(?:<<|>>|ASR),\w+,=$/.test(op.esil)
    ) {
      return op.esil.replace(",", ",31,&,");
    }
    return;
  }
  const match = /^(not|sltu)\s+(\w+),\s*(\w+)(?:,\s*(\w+))?$/.exec(
    op.opcode ?? "",
  );
  if (!match) return;
  const [, mnemonic, dst, left, right] = match;
  if (
    !arch.isGeneralPurposeRegister(dst) || arch.isZeroRegister(dst) ||
    !arch.isGeneralPurposeRegister(left)
  ) return;
  if (mnemonic === "not" && !right) return `0xffffffff,${left},^,${dst},=`;
  if (mnemonic === "sltu" && right && arch.isGeneralPurposeRegister(right)) {
    return `0xffffffff,${right},&,0xffffffff,${left},&,<,${dst},=`;
  }
}

/** A short lift can establish the sampled value. Only a proven reserve
 * and release pair can justify removing the stack effects. */
export function stackLiteral(
  first: IRInstruction,
  second: IRInstruction,
  arch: ArchModel,
) {
  if (first.endAddr !== second.addr) return;
  const before = instructionExprs(first), after = instructionExprs(second);
  const balanced = before.length === 2 &&
    (after.length === 2 || after.length === 3);
  if (
    !balanced &&
    !(before.length === 1 && (after.length === 1 || after.length === 2) &&
      first.mnemonic === "push" && second.mnemonic === "pop" &&
      first.operands[0] instanceof IRConstant)
  ) return;
  for (const inst of [first, second]) {
    if (
      inst.sourceStatement !== undefined || inst.foldedInto !== undefined ||
      inst.unlifted?.length || inst.setsFlags || inst.condCode ||
      inst.isCall() || inst.isJump() || inst.isReturn() || inst.tailCall ||
      inst.opcode === IROpcode.Cmov || inst.opcode === IROpcode.Trap
    ) return;
  }
  const storeFirst = before[0] instanceof AssignExpression &&
    before[0].dst instanceof MemoryExpression;
  const [store, reserve] = storeFirst ? before : [before[1], before[0]];
  const [load, release, copy] = after;
  if (
    !(store instanceof AssignExpression) ||
    !(store.dst instanceof MemoryExpression) ||
    !(store.src instanceof ConstantExpression) || !store.src.integer ||
    !(load instanceof AssignExpression) ||
    !(load.src instanceof MemoryExpression) ||
    !(load.dst instanceof RegisterExpression)
  ) return;
  const slot = store.dst.memref, read = load.src.memref;
  const bits = storageBitWidth(slot);
  if (
    !bits || bits > 64 || bits !== storageBitWidth(read) ||
    !hasFixedBaseOffset(slot) || !hasFixedBaseOffset(read) ||
    slot.address.bits !== read.address.bits ||
    slot.address.absolute !== undefined ||
    read.address.absolute !== undefined ||
    slot.hardwareRegister || read.hardwareRegister || slot.symbol ||
    read.symbol ||
    slot.offset !== (storeFirst ? -bits / 8 : 0) || read.offset !== 0
  ) return;
  const sp = slot.base;
  const currentSP = (reg: IRRegister) => sameRegisterRead(sp, reg, arch);
  const adjusts = (effect: IRExpression, bytes: number) => {
    if (
      !(effect instanceof AssignExpression) ||
      !(effect.dst instanceof RegisterExpression) ||
      !currentSP(effect.dst.register)
    ) return false;
    const step = constantAdjustment(effect.src);
    return step?.offset === bytes &&
      step.base instanceof RegisterExpression &&
      currentSP(step.base.register);
  };
  if (
    sp.temporary || sp.entry || sp.readAt !== undefined ||
    !arch.isStackPointer(sp.name) ||
    sp.size !== arch.stackSlotSize() * 8 || !currentSP(read.base) ||
    (balanced
      ? !adjusts(reserve, -bits / 8) || !adjusts(release, bits / 8)
      : bits !== sp.size || release && !(release instanceof AssignExpression &&
            release.dst instanceof RegisterExpression &&
            currentSP(release.dst.register) &&
            release.src instanceof RegisterExpression &&
            currentSP(release.src.register)))
  ) return;

  // ESIL can sample the load before changing SP and commit it afterwards.
  let result = load.dst;
  if (copy) {
    if (
      !result.register.temporary || result.register.size < bits ||
      !(copy instanceof AssignExpression) ||
      !(copy.src instanceof RegisterExpression) ||
      !sameRegisterRead(result.register, copy.src.register) ||
      !(copy.dst instanceof RegisterExpression)
    ) return;
    result = copy.dst;
  }
  const dst = result.register;
  if (
    dst.temporary || dst.size !== bits ||
    arch.registerBitWidth(dst.name) !== bits ||
    !arch.isGeneralPurposeRegister(dst.name) ||
    arch.isZeroRegister(dst.name) ||
    storageOverlaps(dst, sp, arch)
  ) return;
  const value = exactInteger(store.src.constant.value);
  if (value === undefined) return;

  const operand = first.operands[0], target = second.operands[0];
  if (operand instanceof IRConstant) {
    const immediate = exactInteger(operand.value);
    if (
      immediate === undefined ||
      BigInt.asUintN(bits, immediate) !== BigInt.asUintN(bits, value)
    ) return;
  }
  if (
    target instanceof IRRegister && !sameRegisterRead(dst, target, arch)
  ) return;
  return { balanced, slot, bits, result, value };
}

/** Only a sole program-counter write can finish a transparent transfer. */
export function transparentTransfer(
  effects: readonly IRExpression[],
  arch: ArchModel,
): IRExpression | undefined {
  const write = effects[0];
  return effects.length === 1 && write instanceof AssignExpression &&
      write.dst instanceof RegisterExpression &&
      arch.isProgramCounter(write.dst.register.name)
    ? write.src
    : undefined;
}

/** Control-only guards carry no conditional data definition. A packet
 * with a guarded store or register write must remain a barrier. */
export function controlOnlyGuard(
  effect: ConditionalEffectExpression,
  arch: ArchModel,
): boolean {
  return !!transparentTransfer(effect.whenTrue, arch) &&
    (!effect.whenFalse.length || !!transparentTransfer(effect.whenFalse, arch));
}

/** False for a direct arithmetic flag, true when C means no borrow.
 * A generic setsFlags alone is insufficient (e.g. INC preserves CF). */
export function flagPolarity(
  arch: ArchModel,
  producer: IRInstruction,
  flag: string,
): boolean | undefined {
  if (
    !(producer.expr instanceof AssignExpression) ||
    !(producer.expr.src instanceof BinaryOpExpression)
  ) return;
  const { op } = producer.expr.src;
  const name = producer.mnemonic;
  const add = op === "+" && (name === "add" || name === "adds");
  const sub = op === "-" && (name === "sub" || name === "subs");
  if (flag === "of" || flag === "vf") return add || sub ? false : undefined;
  if (flag !== "cf") return;
  if (add || op === "+" && (name === "adc" || name === "adcs")) return false;
  const arm = arch.arm.aarch64 || arch.arm.literalPool;
  if (sub && name === "subs" && arm) return true;
  if (
    op === "-" && (name === "sub" || name === "sbb") && !arm &&
    arch.isRegister("eax")
  ) return false;
}
