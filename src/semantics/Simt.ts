import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  type IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownValueExpression,
} from "../ir/IR.ts";
import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { hasInstructionBytes } from "../r2/InstructionBytes.ts";
import type {
  DecodedOperandDetails,
  InstructionInfo,
} from "../r2/RadareInterface.ts";

function predicate(
  name: string | undefined,
  arch: ArchModel,
): IRExpression | boolean | undefined {
  if (typeof name !== "string") return;
  const inverted = name.startsWith("!");
  const reg = inverted ? name.slice(1) : name;
  if (reg === "pt") return !inverted;
  if (!arch.isRegister(reg) || arch.registerBitWidth(reg) !== 1) return;
  const read = new RegisterExpression(
    new IRRegister(reg, 1, TypeInfo.boolean()),
  );
  return inverted
    ? new UnaryOpExpression(UnaryOperator.LogicalNot, read)
    : read;
}

/** SM110 direct branches test both predicates for each participating thread. */
export function simtBranchCondition(
  op: InstructionInfo,
  arch: ArchModel,
): IRExpression | undefined {
  const simt = op.opex?.simt;
  if (
    !simt || op.opex?.packet || op.size !== 16 || !hasInstructionBytes(op) ||
    op.jump === undefined || !isAddress(op.jump) ||
    op.fail !== op.addr + op.size
  ) return;
  return transferGuard(simt, arch, op.addr);
}

function transferGuard(
  simt: NonNullable<DecodedOperandDetails["simt"]>,
  arch: ArchModel,
  addr: number,
): IRExpression | undefined {
  let condition: IRExpression | undefined;
  for (const name of [simt.predicate, simt.target_predicate]) {
    const test = predicate(name, arch);
    if (test === true) continue;
    if (!test) return new UnknownValueExpression("transfer predicate", addr);
    condition = condition
      ? new BinaryOpExpression(BinaryOperator.LogAnd, condition, test)
      : test;
  }
  return condition;
}

const word = integerSemantics(32);

/** The SM110 decoder omits the execution guard from data instructions'
 * display text. Use only forms whose participation is per thread. */
export function liftSimtEffects(
  op: InstructionInfo,
  arch: ArchModel,
  inst: IRInstruction,
): void {
  const simt = op.opex?.simt;
  if (!simt || op.opex?.packet) return;
  const complete = op.size === 16 && hasInstructionBytes(op);
  if (inst.isCall()) {
    // Register calls can be predicated even when r2 supplies no fail edge.
    inst.conditionalCall = complete
      ? transferGuard(simt, arch, inst.addr)
      : new UnknownValueExpression("call condition", inst.addr);
    return;
  }
  if (!complete || simt.target_predicate !== undefined) return;
  const bytes = op.bytes!.match(/../g)!.map((hex) => parseInt(hex, 16));
  // Scheduling starts at bit 105. The decoder prints the same ISETP
  // modifiers for other encodings. Require NE.U32.AND P0, PT, Rn, imm, PT
  // with no extended input, secondary output or nontrivial combining guard.
  const scalar = simt.uniform === undefined && simt.space === undefined &&
    bytes[12] === 0 && !(bytes[13] & 1);
  const opcode = bytes[0] | (bytes[1] & 15) << 8;
  const control = integerFromBytes(bytes, 8, word, true);
  const move = scalar && op.type === "mov" && opcode === 0x802 &&
    bytes[3] === 0 && control === 0xf00n;
  const compare = scalar && op.type === "cmp" && opcode === 0x20c &&
    bytes[2] === 0 && bytes[3] !== 255 && control === 0x03f05070n;
  const exit = scalar && (op.type === "trap" || op.type === "ctrap") &&
    opcode === 0x94d && control === 0x03800000n &&
    bytes.slice(2, 8).every((byte) => !byte);
  // LDG, LDC, STG and STL. Uniform destinations have different participation.
  const memory =
    bytes[0] === 0x81 && op.type === "load" && simt.space === "global" ||
    bytes[0] === 0x82 && op.type === "load" && simt.space === "constant" ||
    bytes[0] === 0x86 && op.type === "store" && simt.space === "global" ||
    bytes[0] === 0x87 && op.type === "store" && simt.space === "local";
  if (
    (!move && !compare && !memory && !exit) ||
    (simt.uniform && simt.uniform.rw !== 1)
  ) return;
  const code = bytes[1] >> 4;
  const reg = (code & 7) === 7 ? "pt" : "p" + (code & 7);
  if (simt.predicate !== (code & 8 ? "!" + reg : reg)) return;
  const guard = predicate(simt.predicate, arch);
  if (guard === undefined) return;
  if (guard === false || (move && bytes[2] === 255)) {
    inst.opcode = IROpcode.Nop;
    inst.operands = [];
    return;
  }
  if (memory || exit) {
    // Participation is known even when the address or exit semantics are opaque.
    inst.markUnimplemented(guard === true ? undefined : guard);
    return;
  }
  const name = "r" + bytes[compare ? 3 : 2];
  if (
    !arch.isRegister(name) || arch.registerBitWidth(name) !== 32 ||
    arch.isProgramCounter(name)
  ) return;
  const register = new IRRegister(name, 32);
  const immediate = new IRConstant(
    Number(integerFromBytes(bytes, 4, word, true)),
    32,
  );
  const literal = new ConstantExpression(immediate);
  const dst = compare
    ? predicate("p0", arch)
    : new RegisterExpression(register);
  if (
    !(dst instanceof RegisterExpression) ||
    arch.isProgramCounter(dst.register.name)
  ) return;
  const value = compare
    ? new BinaryOpExpression(
      BinaryOperator.Ne,
      new RegisterExpression(register),
      literal,
      word,
    )
    : literal;
  const write = new AssignExpression(dst, value);
  inst.opcode = IROpcode.Assign;
  inst.setsFlags = false;
  // Operand-only consumers cannot represent a conditional definition.
  inst.operands = guard === true
    ? [dst.register, compare ? value : immediate]
    : [];
  inst.operandSource = undefined;
  inst.expr = guard === true
    ? write
    : new ConditionalEffectExpression(guard, [write]);
}
