// src/analysis/structurer/ControlFlowSynthesizer.ts
// Extracted from Structurer.ts - handles if/else and conditional select synthesis

import {
  AssignExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import {
  AstKind,
  AstNode,
  CallExpr,
  ConditionalExpr,
  ExprStmtNode,
  FunctionNode,
  LoopNode,
  LoopType,
} from "../ast/HighLevelAST.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

const log = new Logger("ControlFlowSynthesizer");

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
   * Check if there's a conditional jump instruction
   */
  hasCJmp(insts: IRInstruction[]): boolean {
    return insts.some((ci) => ci.opcode === IROpcode.CJmp);
  }

  /**
   * Move trailing printf calls that look like loop body into a LoopNode
   */
  moveTrailingPrintfIntoLoop(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length - 1; i++) {
      try {
        const cur = stmts[i];
        const nxt = stmts[i + 1];
        if (
          cur &&
          cur.kind === AstKind.Loop &&
          nxt &&
          nxt.kind === AstKind.ExprStmt
        ) {
          const ce = (nxt as ExprStmtNode).expr as CallExpr;
          if (
            ce &&
            typeof ce.func === "string" &&
            ce.func.toString().includes("printf")
          ) {
            if (Array.isArray(ce.args) && ce.args.length > 0) {
              const a0 = ce.args[0] as any;
              if (
                a0 &&
                a0.kind === AstKind.Const &&
                typeof a0.value === "string"
              ) {
                const fmt = a0.value as string;
                if (this.isPrintfLoopPattern(fmt)) {
                  (cur as LoopNode).body.statements.push(nxt);
                  stmts.splice(i + 1, 1);
                }
              }
            }
          }
        }
      } catch (e) { log.debug("suppressed: " + e); }
    }
  }

  /**
   * Check if a printf format string matches loop output patterns
   */
  private isPrintfLoopPattern(fmt: string): boolean {
    return fmt.includes("Count") || fmt.includes("%d");
  }

  /**
   * Extract a conditional expression from a csel/cmov instruction.
   * Returns the destination register and the conditional expression.
   */
  extractConditionalFromCsel(
    inst: IRInstruction,
    idx: number,
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapOperandFn: (op: any) => any,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    if (inst?.opcode !== IROpcode.Cmov || inst.operands.length < 3) {
      return undefined;
    }

    const dstReg = this.registerName(inst.operands[0]);
    const trueReg = this.registerName(inst.operands[1]);
    const falseReg = this.registerName(inst.operands[2]);

    if (!dstReg || !trueReg || !falseReg) return undefined;

    // Find value assigned to a register by looking backward. A defining
    // csel is expanded recursively so chained selects (clang's branchless
    // nested if/else) become nested ternaries instead of dangling register
    // references that skip a whole branch.
    const findRegValue = (regName: string): any | undefined => {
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
