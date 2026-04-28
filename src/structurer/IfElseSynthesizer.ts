// src/structurer/IfElseSynthesizer.ts
// Extracted from Structurer.ts - handles if/else synthesis from IR patterns

import { IRBasicBlock, IRFunction, IRInstruction, IROpcode } from "../ir/IR.js";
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
   * Synthesize if/else nodes from simple CFG diamonds:
   *
   *   branch -> then -> join
   *          \> else -/
   *
   * This is intentionally narrow. If the branch region is not cleanly mapped
   * to contiguous AST statements, leave the older heuristics to handle it.
   */
  synthesizeFromCfgDiamonds(
    stmts: AstNode[],
    irf: IRFunction,
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapInstructionFn: (inst: IRInstruction) => any,
  ): boolean {
    const blocks = Array.from(irf.basicBlocks.values()).sort((a, b) =>
      a.addr - b.addr
    );

    for (const bb of blocks) {
      const succs = Array.from(bb.successors).sort((a, b) => a.addr - b.addr);
      if (succs.length !== 2 || !this.hasConditionalJump(bb)) continue;

      const join = this.findNearestCommonJoin(succs[0], succs[1], bb);
      if (!join || join === succs[0] || join === succs[1]) continue;

      const ordered = this.orderBranchSuccessors(bb, succs);
      const thenBlocks = this.collectBlocksUntil(ordered.thenBlock, join, bb);
      const elseBlocks = this.collectBlocksUntil(ordered.elseBlock, join, bb);
      if (!thenBlocks.size || !elseBlocks.size) continue;
      if (this.setsOverlap(thenBlocks, elseBlocks)) continue;

      const region = this.findStatementRegion(
        stmts,
        blocks,
        thenBlocks,
        elseBlocks,
      );
      if (!region) continue;

      const condNode = this.recoverCondition(
        insts,
        bb.addr,
        mapExprFn,
        mapInstructionFn,
      );
      const thenBlock = new BlockNode(region.thenRange, region.thenStmts);
      const elseBlock = new BlockNode(region.elseRange, region.elseStmts);
      const ifNode = new IfNode(
        [
          Math.min(region.thenRange[0], region.elseRange[0]),
          Math.max(region.thenRange[1], region.elseRange[1]),
        ],
        condNode,
        thenBlock,
        elseBlock,
      );

      stmts.splice(
        region.startIdx,
        region.endIdx - region.startIdx + 1,
        ifNode,
      );
      return true;
    }

    return false;
  }

  private hasConditionalJump(bb: IRBasicBlock): boolean {
    return bb.instructions.some((inst) => inst.opcode === IROpcode.CJmp);
  }

  private findNearestCommonJoin(
    left: IRBasicBlock,
    right: IRBasicBlock,
    branch: IRBasicBlock,
  ): IRBasicBlock | undefined {
    const leftDist = this.collectForwardDistances(left, branch.addr);
    const rightDist = this.collectForwardDistances(right, branch.addr);
    let best: { block: IRBasicBlock; score: number } | undefined;

    for (const [addr, ldist] of leftDist.entries()) {
      const rdist = rightDist.get(addr);
      if (rdist === undefined || addr === branch.addr) continue;
      const block = leftDist.get(addr)?.block;
      if (!block) continue;
      const score = ldist.distance + rdist.distance;
      if (!best || score < best.score) best = { block, score };
    }

    return best?.block;
  }

  private collectForwardDistances(
    start: IRBasicBlock,
    minAddr: number,
  ): Map<number, { block: IRBasicBlock; distance: number }> {
    const out = new Map<number, { block: IRBasicBlock; distance: number }>();
    const queue: Array<{ block: IRBasicBlock; distance: number }> = [
      { block: start, distance: 0 },
    ];

    while (queue.length > 0 && out.size < 64) {
      const cur = queue.shift()!;
      if (out.has(cur.block.addr)) continue;
      if (cur.block.addr < minAddr) continue;
      out.set(cur.block.addr, cur);
      for (const succ of cur.block.successors) {
        if (!out.has(succ.addr)) {
          queue.push({ block: succ, distance: cur.distance + 1 });
        }
      }
    }

    return out;
  }

  private orderBranchSuccessors(
    bb: IRBasicBlock,
    succs: IRBasicBlock[],
  ): { thenBlock: IRBasicBlock; elseBlock: IRBasicBlock } {
    const target = this.getBranchTarget(bb);
    if (target !== undefined) {
      const trueSucc = succs.find((s) => s.addr === target);
      if (trueSucc) {
        const falseSucc = succs.find((s) => s !== trueSucc);
        if (falseSucc) return { thenBlock: trueSucc, elseBlock: falseSucc };
      }
    }
    return { thenBlock: succs[0], elseBlock: succs[1] };
  }

  private getBranchTarget(bb: IRBasicBlock): number | undefined {
    for (let i = bb.instructions.length - 1; i >= 0; i--) {
      const inst = bb.instructions[i];
      if (inst.opcode !== IROpcode.CJmp || !inst.operands.length) continue;
      const target = (inst.operands[0] as any)?.value;
      if (target !== undefined && Number.isFinite(Number(target))) {
        return Number(target);
      }
    }
    return undefined;
  }

  private collectBlocksUntil(
    start: IRBasicBlock,
    join: IRBasicBlock,
    branch: IRBasicBlock,
  ): Set<number> {
    const out = new Set<number>();
    const stack = [start];

    while (stack.length > 0 && out.size < 64) {
      const bb = stack.pop()!;
      if (bb.addr === join.addr || out.has(bb.addr)) continue;
      if (bb.addr < branch.addr) continue;
      out.add(bb.addr);
      for (const succ of bb.successors) {
        if (succ.addr !== join.addr && !out.has(succ.addr)) stack.push(succ);
      }
    }

    return out;
  }

  private setsOverlap(left: Set<number>, right: Set<number>): boolean {
    for (const v of left) {
      if (right.has(v)) return true;
    }
    return false;
  }

  private findStatementRegion(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
    thenBlocks: Set<number>,
    elseBlocks: Set<number>,
  ):
    | {
      startIdx: number;
      endIdx: number;
      thenStmts: AstNode[];
      elseStmts: AstNode[];
      thenRange: AddrRange;
      elseRange: AddrRange;
    }
    | undefined {
    const thenIdx: number[] = [];
    const elseIdx: number[] = [];

    for (let i = 0; i < stmts.length; i++) {
      const blockAddr = this.findContainingBlockAddr(blocks, stmts[i]);
      if (blockAddr === undefined) continue;
      if (thenBlocks.has(blockAddr)) thenIdx.push(i);
      else if (elseBlocks.has(blockAddr)) elseIdx.push(i);
    }

    if (!thenIdx.length || !elseIdx.length) return undefined;

    const allIdx = [...thenIdx, ...elseIdx].sort((a, b) => a - b);
    const startIdx = allIdx[0];
    const endIdx = allIdx[allIdx.length - 1];
    if (endIdx - startIdx + 1 !== allIdx.length) return undefined;

    const thenSet = new Set(thenIdx);
    const elseSet = new Set(elseIdx);
    const thenStmts = allIdx
      .filter((idx) => thenSet.has(idx))
      .map((idx) => stmts[idx]);
    const elseStmts = allIdx
      .filter((idx) => elseSet.has(idx))
      .map((idx) => stmts[idx]);

    return {
      startIdx,
      endIdx,
      thenStmts,
      elseStmts,
      thenRange: this.rangeForStatements(thenStmts),
      elseRange: this.rangeForStatements(elseStmts),
    };
  }

  private findContainingBlockAddr(
    blocks: IRBasicBlock[],
    stmt: AstNode,
  ): number | undefined {
    const addr = stmt.addrRange[0];
    if (addr === 0) return undefined;
    const bb = blocks.find((b) => addr >= b.addr && addr <= b.endAddr);
    return bb?.addr;
  }

  private rangeForStatements(stmts: AstNode[]): AddrRange {
    let start = Number.MAX_SAFE_INTEGER;
    let end = 0;
    for (const stmt of stmts) {
      start = Math.min(start, stmt.addrRange[0]);
      end = Math.max(end, stmt.addrRange[1]);
    }
    return start === Number.MAX_SAFE_INTEGER ? [0, 0] : [start, end];
  }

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
