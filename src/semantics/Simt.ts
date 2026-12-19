import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  BinaryOpExpression,
  type IRExpression,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { hasInstructionBytes, isAddress } from "../r2/AddressRange.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

/** SM110 direct branches test both predicates for each participating thread.
 * PT is true. The decoder classifies branches guarded by !PT as nops. */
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
    if (name === "pt") continue;
    if (typeof name !== "string") return;
    const inverted = name.startsWith("!");
    const reg = inverted ? name.slice(1) : name;
    if (
      reg === "pt" || !arch.isRegister(reg) || arch.registerBitWidth(reg) !== 1
    ) return;
    const read = new RegisterExpression(
      new IRRegister(reg, 1, TypeInfo.boolean()),
    );
    const test = inverted
      ? new UnaryOpExpression(UnaryOperator.LogicalNot, read)
      : read;
    condition = condition
      ? new BinaryOpExpression(BinaryOperator.LogAnd, condition, test)
      : test;
  }
  return condition;
}
