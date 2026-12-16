// src/analysis/structurer/ControlFlowSynthesizer.ts
// Extracted from Structurer.ts - handles if/else and conditional select synthesis

import {
  AssignExpression,
  type IRExpression,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { ConditionalExpr, type ExprNode } from "../ast/HighLevelAST.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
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
   * Extract a conditional expression from a csel/cmov instruction.
   * Returns the destination register and the conditional expression.
   */
  extractConditionalFromCsel(
    inst: IRInstruction,
    idx: number,
    insts: IRInstruction[],
    mapExprFn: (expr: IRExpression) => ExprNode,
    mapOperandFn: (op: IROperand) => ExprNode,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    if (inst?.opcode !== IROpcode.Cmov || inst.operands.length < 2) {
      return undefined;
    }

    const dstReg = this.registerName(inst.operands[0]);
    const trueReg = this.registerName(inst.operands[1]);
    // arm64 csel names both arms; x86 `cmovcc dst, src` keeps dst on the
    // false path.
    const falseReg = inst.operands.length >= 3
      ? this.registerName(inst.operands[2])
      : dstReg;

    if (!dstReg || !trueReg || !falseReg) return undefined;

    // Find value assigned to a register by looking backward. A defining
    // csel is expanded recursively so chained selects (clang's branchless
    // nested if/else) become nested ternaries instead of dangling register
    // references that skip a whole branch.
    const findRegValue = (regName: string): ExprNode | undefined => {
      for (let k = idx - 1; k >= Math.max(0, idx - 20); k--) {
        const pi = insts[k];
        if (pi?.opcode === IROpcode.Cmov) {
          const nestedDst = this.registerName(pi.operands?.[0]);
          if (nestedDst === regName) {
            const nested = this.extractConditionalFromCsel(
              pi,
              k,
              insts,
              mapExprFn,
              mapOperandFn,
            );
            if (nested) return nested.expr;
            return undefined;
          }
          continue;
        }
        if (!pi?.expr) continue;
        if (pi.expr instanceof AssignExpression) {
          const dst = pi.expr.dst;
          const src = pi.expr.src;
          if (
            dst instanceof RegisterExpression && dst.register.name === regName
          ) {
            return mapExprFn(src);
          }
        }
      }
      return undefined;
    };

    let trueAst = findRegValue(trueReg);
    let falseAst = findRegValue(falseReg);

    // Fallback to register references
    if (!trueAst) {
      trueAst = mapExprFn(
        new RegisterExpression(
          new IRRegister(trueReg, this.arch.registerBitWidth(trueReg)),
        ),
      );
    }
    if (!falseAst) {
      falseAst = mapExprFn(
        new RegisterExpression(
          new IRRegister(falseReg, this.arch.registerBitWidth(falseReg)),
        ),
      );
    }

    const condition = new ConditionRecovery(insts, (op) => mapOperandFn(op))
      .conditionForConsumer(idx, 6);
    if (!condition) return undefined;

    return {
      dst: dstReg,
      expr: new ConditionalExpr(
        condition.addrRange,
        condition,
        trueAst,
        falseAst,
      ),
    };
  }

  private registerName(operand: unknown): string | undefined {
    return operand instanceof IRRegister ? operand.name : undefined;
  }
}
