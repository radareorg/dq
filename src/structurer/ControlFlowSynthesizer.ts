// src/analysis/structurer/ControlFlowSynthesizer.ts
// Extracted from Structurer.ts - handles if/else and conditional select synthesis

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
import { ArchModel } from "../arch/ArchUtils.ts";

/**
 * Handles synthesis of control flow structures (if/else, loops) from IR patterns.
 */
export class ControlFlowSynthesizer {
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  /**
   * Check if the instruction list contains actual conditional control flow
   */
  hasConditionalFlow(insts: IRInstruction[]): boolean {
    return insts.some(
      (ci) => ci.opcode === IROpcode.Cmov || ci.opcode === IROpcode.CJmp,
    );
  }

  /**
   * Extract a conditional expression from a select instruction.
   * Returns the destination register and the conditional expression.
   */
  recoverSelect(
    inst: IRInstruction,
    idx: number,
    insts: IRInstruction[],
    mapExprFn: (expr: IRExpression) => ExprNode,
    mapOperandFn: (op: IROperand) => ExprNode,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    const select = selectOperands(inst);
    if (!select) return;
    const condition = inst.sourceCondition ??
      new ConditionRecovery(insts, mapOperandFn).conditionForConsumer(idx, 6);
    if (!condition) return;

    // Expand chained selects at their definitions. Stop at an overlap even
    // when the write is too narrow to supply the value being read.
    const findRegValue = (reg: IRRegister): ExprNode | undefined => {
      const overlaps = this.arch.overlappingRegisters(reg.name);
      for (let k = idx - 1; k >= Math.max(0, idx - 20); k--) {
        const prev = insts[k];
        if (
          instructionHasStateBarrier(prev) || prev.isCall() || prev.isJump()
        ) break;
        if (prev.opcode === IROpcode.Cmov) {
          const dst = prev.operands[0];
          if (!(dst instanceof IRRegister)) break;
          if (sameRegisterRead(dst, reg, this.arch)) {
            return this.recoverSelect(prev, k, insts, mapExprFn, mapOperandFn)
              ?.expr;
          }
          if (overlaps.has(dst.name)) break;
          continue;
        }
        if (!(prev.expr instanceof AssignExpression)) continue;
        const { dst, src } = prev.expr;
        if (!(dst instanceof RegisterExpression)) continue;
        if (sameRegisterRead(dst.register, reg, this.arch)) {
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
}
