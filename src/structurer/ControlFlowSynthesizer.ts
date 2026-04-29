// src/analysis/structurer/ControlFlowSynthesizer.ts
// Extracted from Structurer.ts - handles if/else and conditional select synthesis

import {
  AssignExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.js";
import {
  AddrRange,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { registerSizeFromName } from "../arch/ArchUtils.js";

/**
 * Handles synthesis of control flow structures (if/else, loops) from IR patterns.
 */
export class ControlFlowSynthesizer {
  private log = new Logger("ControlFlowSynthesizer");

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
   * Synthesize if/else from two printf-like calls when there's a conditional branch.
   * Returns true if synthesis was performed.
   */
  synthesizeIfElseFromPrintfPair(
    stmts: AstNode[],
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapInstructionFn: (inst: IRInstruction) => any,
  ): boolean {
    const printfIdx: number[] = [];
    for (let si = 0; si < stmts.length; si++) {
      const s: any = stmts[si];
      if (s && s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as any;
        if (ce && ce.kind === AstKind.Call) {
          const fn = (ce.func || "").toString();
          if (/printf/.test(fn)) printfIdx.push(si);
        }
      }
    }

    if (printfIdx.length !== 2) return false;

    const iThen = printfIdx[0];
    const iElse = printfIdx[1];
    const thenStmt = stmts[iThen] as AstNode;
    const elseStmt = stmts[iElse] as AstNode;
    const rng0: AddrRange = (thenStmt as any).addrRange || [0, 0];
    const rng1: AddrRange = (elseStmt as any).addrRange || [0, 0];

    // Recover condition from nearby compare or cjmp
    let condNode: any = undefined;
    try {
      const thenAddr = rng0[0] || 0;
      let candidates = insts.filter(
        (ci) => ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp,
      );

      if (candidates.length > 0) {
        candidates = candidates
          .map((ci) => ({
            ci,
            dist: Math.abs((ci.addr || 0) - thenAddr),
          }))
          .sort((a, b) => a.dist - b.dist)
          .map((x) => x.ci);

        for (const cmp of candidates) {
          if (cmp && cmp.expr) {
            try {
              condNode = mapExprFn((cmp.expr as any).src || cmp.expr);
            } catch (e) {
              condNode = mapInstructionFn(cmp);
            }
          }
          if (condNode) break;
        }
      }
    } catch (e) {
      this.log.debug("Condition recovery failed: " + e);
    }

    if (!condNode) {
      return false;
    }

    const minA = Math.min(rng0[0] || 0, rng1[0] || 0);
    const maxA = Math.max(rng0[1] || rng0[0] || 0, rng1[1] || rng1[0] || 0);
    const thenBlock = new BlockNode(rng0, [thenStmt]);
    const elseBlock = new BlockNode(rng1, [elseStmt]);
    const ifNode = new IfNode([minA, maxA], condNode, thenBlock, elseBlock);

    // Replace the two printf statements with the IfNode
    stmts.splice(iElse, 1);
    stmts.splice(iThen, 1, ifNode);

    return true;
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
      } catch (e) {}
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
    const condCode = this.conditionCode(inst);

    if (!dstReg || !trueReg || !falseReg) return undefined;

    // Find value assigned to a register by looking backward
    const findRegValue = (regName: string): any | undefined => {
      for (let k = idx - 1; k >= Math.max(0, idx - 20); k--) {
        const pi = insts[k];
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
          new IRRegister(trueReg, registerSizeFromName(trueReg)),
        ),
      );
    }
    if (!falseAst) {
      falseAst = mapExprFn(
        new RegisterExpression(
          new IRRegister(falseReg, registerSizeFromName(falseReg)),
        ),
      );
    }

    // Find nearby cmp instruction
    let cmpInst: IRInstruction | undefined;
    for (let k = idx - 1; k >= Math.max(0, idx - 6); k--) {
      if (insts[k]?.opcode === IROpcode.Cmp) {
        cmpInst = insts[k];
        break;
      }
    }

    const opMap: Record<string, BinaryOperator> = {
      eq: BinaryOperator.Eq,
      z: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      nz: BinaryOperator.Ne,
      gt: BinaryOperator.Gt,
      ge: BinaryOperator.Ge,
      lt: BinaryOperator.Lt,
      le: BinaryOperator.Le,
      hi: BinaryOperator.Gt,
      hs: BinaryOperator.Ge,
      lo: BinaryOperator.Lt,
      ls: BinaryOperator.Le,
      cs: BinaryOperator.Ge,
      cc: BinaryOperator.Lt,
    };

    if (!condCode || !opMap[condCode]) return undefined;
    const op = opMap[condCode];
    const condRange: AddrRange = [inst.addr, inst.endAddr];

    let leftAst: any;
    let rightAst: any;
    if (cmpInst?.operands && cmpInst.operands.length >= 2) {
      leftAst = mapOperandFn(cmpInst.operands[0]);
      rightAst = mapOperandFn(cmpInst.operands[1]);
    }

    if (!leftAst || !rightAst) return undefined;

    const condition = new BinaryExpr(condRange, op, leftAst, rightAst);
    return {
      dst: dstReg,
      expr: new ConditionalExpr(condRange, condition, trueAst, falseAst),
    };
  }

  private registerName(operand: unknown): string | undefined {
    return operand instanceof IRRegister ? operand.name : undefined;
  }

  private conditionCode(inst: IRInstruction): string | undefined {
    const raw = (inst as any).condCode;
    return typeof raw === "string" && raw.length > 0
      ? raw.toLowerCase()
      : undefined;
  }
}
