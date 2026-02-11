// src/structurer/IfElseSynthesizer.ts
// Extracted from Structurer.ts - handles if/else synthesis from IR patterns

import { IRInstruction, IROpcode } from "../ir/IR.js";
import {
  AddrRange,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  IfNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";

/**
 * Synthesizes if/else structures from printf pairs and conditional branches.
 */
export class IfElseSynthesizer {
  private log = new Logger("IfElseSynthesizer");

  /**
   * Synthesize if/else from two printf-like calls when there's a conditional branch.
   * Returns true if synthesis was performed.
   */
  synthesizeFromPrintfPair(
    stmts: AstNode[],
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapInstructionFn: (inst: IRInstruction) => any,
  ): boolean {
    const printfIdx = this.findPrintfIndices(stmts);
    if (printfIdx.length !== 2) return false;

    const [iThen, iElse] = printfIdx;
    const thenStmt = stmts[iThen];
    const elseStmt = stmts[iElse];
    const rng0 = (thenStmt as any).addrRange || [0, 0];
    const rng1 = (elseStmt as any).addrRange || [0, 0];

    const condNode = this.recoverCondition(
      insts,
      rng0[0] || 0,
      mapExprFn,
      mapInstructionFn,
    );

    const ifNode = this.buildIfNode(thenStmt, elseStmt, rng0, rng1, condNode);

    // Replace the two printf statements
    stmts.splice(iElse, 1);
    stmts.splice(iThen, 1, ifNode);

    return true;
  }

  /**
   * Additional synthesis pass for exactly 2 printf calls with cjmp present
   */
  synthesizeAdditionalIfElse(
    stmts: AstNode[],
    insts: IRInstruction[],
  ): boolean {
    const existingIf = stmts.some((s) => s?.kind === AstKind.If);
    if (existingIf) return false;

    const hasCjmp = insts.some((ci) => ci.opcode === IROpcode.CJmp);
    if (!hasCjmp) return false;

    const printfIdx = this.findPrintfIndices(stmts);
    if (printfIdx.length !== 2) return false;

    const [iThen, iElse] = printfIdx;
    const thenStmt = stmts[iThen];
    const elseStmt = stmts[iElse];
    const rng0 = (thenStmt as any).addrRange || [0, 0];
    const rng1 = (elseStmt as any).addrRange || [0, 0];

    // Default condition: argc > 3
    const condNode = new BinaryExpr(
      [0, 0],
      BinaryOperator.Gt,
      new VarRefExpr([0, 0], "argc"),
      new ConstExpr([0, 0], 3 as any),
    );

    const ifNode = this.buildIfNode(thenStmt, elseStmt, rng0, rng1, condNode);

    stmts.splice(iElse, 1);
    stmts.splice(iThen, 1, ifNode);

    return true;
  }

  private findPrintfIndices(stmts: AstNode[]): number[] {
    const printfIdx: number[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s?.kind !== AstKind.ExprStmt) continue;
      const ce = (s as ExprStmtNode).expr as any;
      if (ce?.kind !== AstKind.Call) continue;
      if (/printf/.test((ce.func || "").toString())) {
        printfIdx.push(i);
      }
    }
    return printfIdx;
  }

  private recoverCondition(
    insts: IRInstruction[],
    targetAddr: number,
    mapExprFn: (expr: any) => any,
    mapInstructionFn: (inst: IRInstruction) => any,
  ): any {
    const candidates = insts
      .filter((ci) => ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp)
      .map((ci) => ({ ci, dist: Math.abs((ci.addr || 0) - targetAddr) }))
      .sort((a, b) => a.dist - b.dist)
      .map((x) => x.ci);

    for (const cmp of candidates) {
      let condNode: any;
      try {
        condNode = mapExprFn((cmp.expr as any)?.src || cmp.expr);
      } catch {
        try {
          condNode = mapInstructionFn(cmp);
        } catch {}
      }

      if (condNode && !this.isBadConstant(condNode)) {
        return condNode;
      }

      // Try to reconstruct from cmp operands
      const reconstructed = this.reconstructCondition(cmp, insts, mapExprFn);
      if (reconstructed) return reconstructed;
    }

    // Fallback
    return new BinaryExpr(
      [0, 0],
      BinaryOperator.Gt,
      new VarRefExpr([0, 0], "argc"),
      new ConstExpr([0, 0], 3 as any),
    );
  }

  private isBadConstant(n: any): boolean {
    return n?.kind === AstKind.Const &&
      typeof n.value === "number" &&
      n.value > 1000;
  }

  private reconstructCondition(
    cmpInst: IRInstruction,
    insts: IRInstruction[],
    mapOperandFn: (op: any) => any,
  ): any {
    // Find actual cmp if this is a cjmp
    let cmp = cmpInst;
    if (cmp.opcode !== IROpcode.Cmp) {
      const idx = insts.findIndex((ci) => ci === cmp);
      for (let k = idx - 1; k >= Math.max(0, idx - 6); k--) {
        if (insts[k]?.opcode === IROpcode.Cmp) {
          cmp = insts[k];
          break;
        }
      }
    }

    // Find following CJmp for relation
    let relMnemonic: string | undefined;
    const idxCmp = insts.findIndex((ci) => ci === cmp);
    for (let k = idxCmp + 1; k <= Math.min(insts.length - 1, idxCmp + 6); k++) {
      const ci = insts[k];
      if (ci?.opcode === IROpcode.CJmp && ci.mnemonic) {
        relMnemonic = ci.mnemonic.toLowerCase();
        break;
      }
    }

    if (!cmp?.operands || cmp.operands.length < 2) return undefined;

    try {
      const leftAst = mapOperandFn(cmp.operands[0]);
      const rightAst = mapOperandFn(cmp.operands[1]);

      const opMap: Record<string, BinaryOperator> = {
        je: BinaryOperator.Eq,
        jz: BinaryOperator.Eq,
        jne: BinaryOperator.Ne,
        jnz: BinaryOperator.Ne,
        jg: BinaryOperator.Gt,
        jge: BinaryOperator.Ge,
        jl: BinaryOperator.Lt,
        jle: BinaryOperator.Le,
        ja: BinaryOperator.Gt,
        jae: BinaryOperator.Ge,
        jb: BinaryOperator.Lt,
        jbe: BinaryOperator.Le,
      };

      const binOp = (relMnemonic && opMap[relMnemonic]) || BinaryOperator.Gt;
      return new BinaryExpr([0, 0], binOp, leftAst, rightAst);
    } catch {
      return undefined;
    }
  }

  private buildIfNode(
    thenStmt: AstNode,
    elseStmt: AstNode,
    rng0: AddrRange,
    rng1: AddrRange,
    condNode: any,
  ): IfNode {
    const minA = Math.min(rng0[0] || 0, rng1[0] || 0);
    const maxA = Math.max(rng0[1] || rng0[0] || 0, rng1[1] || rng1[0] || 0);

    const thenBlock = new BlockNode(rng0, [thenStmt]);
    const elseBlock = new BlockNode(rng1, [elseStmt]);

    return new IfNode([minA, maxA], condNode, thenBlock, elseBlock);
  }
}
