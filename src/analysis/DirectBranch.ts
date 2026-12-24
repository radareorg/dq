import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IROpcode,
  isPlainValue,
  RegisterExpression,
  someIRExpression,
} from "../ir/IR.ts";

// A direct edge must agree with both the lifted PC write and the CFG.
// Delay slots, indirect transfers and branches with extra effects stay opaque.
export function directBranch(block: IRBasicBlock, arch: ArchModel) {
  const jump = block.instructions.at(-1);
  if (
    !jump?.isJump() || jump.jump === undefined ||
    !Number.isSafeInteger(jump.jump) || jump.delaySlots ||
    jump.opType && jump.opType !== jump.opcode ||
    jump.tailCall || jump.callTarget || jump.callTargetAddr !== undefined ||
    jump.sourceCondition || jump.explicitPredicate || jump.sourceSwitch ||
    jump.hardwareLoopLatch || jump.branchPredicate || jump.sampledCallee ||
    jump.unlifted?.length || jump.foldedInto !== undefined ||
    jump.sourceStatement !== undefined || jump.setsFlags || jump.flagResult ||
    block.switchOp || instructionExprs(jump).length !== 1 ||
    jump.exprs?.length && jump.exprs[0] !== jump.expr
  ) return false;
  const targets = new Set([jump.jump]);
  let effect = jump.expr;
  if (jump.opcode === IROpcode.CJmp) {
    if (
      jump.fail === undefined || !Number.isSafeInteger(jump.fail) ||
      !(effect instanceof ConditionalEffectExpression) ||
      effect.whenTrue.length !== 1 || effect.whenFalse.length ||
      !isPlainValue(effect.condition, false) ||
      someIRExpression(
        effect.condition,
        (n) =>
          n instanceof BinaryOpExpression &&
          (!!n.floating || ["/", "%", "~/", "~%"].includes(n.op)),
      )
    ) return false;
    targets.add(jump.fail);
    effect = effect.whenTrue[0];
  } else if (jump.fail !== undefined) return false;
  return effect instanceof AssignExpression &&
    effect.dst instanceof RegisterExpression &&
    arch.isProgramCounter(effect.dst.register.name) &&
    effect.src instanceof ConstantExpression &&
    Number(effect.src.constant.value) === jump.jump &&
    targets.size === block.successors.size &&
    [...block.successors].every((s) =>
      targets.has(s.addr) && s.predecessors.has(block)
    );
}
