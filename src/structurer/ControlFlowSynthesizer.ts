import {
  AssignExpression,
  instructionHasStateBarrier,
  IRExpression,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { ConditionalExpr, type ExprNode } from "../ast/HighLevelAST.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import { selectOperands } from "../arch/Instructions.ts";
import { sameRegisterRead } from "../ir/Storage.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** Resolve one select at its definition, including nested selects. */
export function recoverSelect(
  insts: IRInstruction[],
  idx: number,
  arch: ArchModel,
  mapExprFn: (expr: IRExpression) => ExprNode,
  mapOperandFn: (op: IROperand) => ExprNode,
): { dst: string; expr: ConditionalExpr } | undefined {
  const inst = insts[idx];
  const select = selectOperands(inst);
  if (!select) return;
  const condition = inst.sourceCondition ??
    new ConditionRecovery(
      insts,
      mapOperandFn,
      (a, b) => arch.sameRegister(a, b),
    )
      .conditionForConsumer(idx, 6);
  if (!condition) return;

  // Expand chained selects at their definitions. Stop at an overlap even
  // when the write is too narrow to supply the value being read.
  const findRegValue = (reg: IRRegister): ExprNode | undefined => {
    const overlaps = arch.overlappingRegisters(reg.name);
    for (let k = idx - 1; k >= Math.max(0, idx - 20); k--) {
      const prev = insts[k];
      if (
        instructionHasStateBarrier(prev) || prev.isCall() || prev.isJump()
      ) break;
      if (prev.opcode === IROpcode.Cmov) {
        const dst = prev.operands[0];
        if (!(dst instanceof IRRegister)) break;
        if (sameRegisterRead(dst, reg, arch)) {
          return recoverSelect(insts, k, arch, mapExprFn, mapOperandFn)
            ?.expr;
        }
        if (overlaps.has(dst.name)) break;
        continue;
      }
      if (!(prev.expr instanceof AssignExpression)) continue;
      const { dst, src } = prev.expr;
      if (!(dst instanceof RegisterExpression)) continue;
      if (sameRegisterRead(dst.register, reg, arch)) {
        return mapExprFn(src);
      }
      if (overlaps.has(dst.register.name)) break;
    }
  };
  const arm = (value: IROperand): ExprNode => {
    const reg = value instanceof RegisterExpression ? value.register : value;
    if (reg instanceof IRRegister) {
      return findRegValue(reg) ?? mapExprFn(new RegisterExpression(reg));
    }
    return value instanceof IRExpression
      ? mapExprFn(value)
      : mapOperandFn(value);
  };
  return {
    dst: select.dst.name,
    expr: new ConditionalExpr(
      condition.addrRange,
      condition,
      arm(select.whenTrue),
      arm(select.whenFalse),
    ),
  };
}
