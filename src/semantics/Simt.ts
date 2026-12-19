import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  type IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { hasInstructionBytes, isAddress } from "../r2/AddressRange.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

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
  let condition: IRExpression | undefined;
  for (const name of [simt.predicate, simt.target_predicate]) {
    const test = predicate(name, arch);
    if (test === true) continue;
    if (!test) return;
    condition = condition
      ? new BinaryOpExpression(BinaryOperator.LogAnd, condition, test)
      : test;
  }
  return condition;
}

const word = integerSemantics(32);

/** SM110 MOV immediate, full register only. The decoder also classifies
 * special-register reads as moves and omits the guard from display text. */
export function liftSimtMove(
  op: InstructionInfo,
  arch: ArchModel,
  inst: IRInstruction,
): void {
  const simt = op.opex?.simt;
  if (
    !simt || op.opex?.packet || op.type !== "mov" || op.size !== 16 ||
    !hasInstructionBytes(op) || simt.target_predicate !== undefined ||
    simt.space !== undefined || simt.uniform !== undefined
  ) return;
  const bytes = op.bytes!.match(/../g)!.map((hex) => parseInt(hex, 16));
  // Form 0x802 with all four byte enables. Scheduling starts at bit 105.
  if (
    (bytes[0] | (bytes[1] & 15) << 8) !== 0x802 || bytes[3] !== 0 ||
    integerFromBytes(bytes, 8, word, true) !== 0xf00n ||
    bytes[12] !== 0 || (bytes[13] & 1)
  ) return;
  const code = bytes[1] >> 4;
  const reg = (code & 7) === 7 ? "pt" : "p" + (code & 7);
  if (simt.predicate !== (code & 8 ? "!" + reg : reg)) return;
  const guard = predicate(simt.predicate, arch);
  if (guard === undefined) return;
  if (guard === false || bytes[2] === 255) {
    inst.opcode = IROpcode.Nop;
    inst.operands = [];
    return;
  }
  const dst = "r" + bytes[2];
  // An ambiguous profile must never turn a data move into a jump.
  if (
    !arch.isRegister(dst) || arch.registerBitWidth(dst) !== 32 ||
    arch.isProgramCounter(dst)
  ) return;
  const register = new IRRegister(dst, 32);
  const value = new IRConstant(
    Number(integerFromBytes(bytes, 4, word, true)),
    32,
  );
  const write = new AssignExpression(
    new RegisterExpression(register),
    new ConstantExpression(value),
  );
  inst.opcode = IROpcode.Assign;
  // Operand-only consumers cannot represent a conditional definition.
  inst.operands = guard === true ? [register, value] : [];
  inst.operandSource = undefined;
  inst.expr = guard === true
    ? write
    : new ConditionalEffectExpression(guard, [write]);
}
