// src/structurer/IfElseSynthesizer.ts
// Extracted from Structurer.ts - handles if/else synthesis from IR patterns

import { IRBasicBlock, IRFunction, IRInstruction, IROpcode } from "../ir/IR.ts";
import { AddrRange, AstNode, BlockNode, IfNode } from "../ast/HighLevelAST.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";

/** Synthesizes if/else structures from CFG diamonds with condition facts. */
export class IfElseSynthesizer {
  /**
   * Synthesize if/else nodes from simple CFG diamonds:
   *
   *   branch -> then -> join
   *          \> else -/
   *
   * This is intentionally narrow. If the branch region is not cleanly mapped
   * to contiguous AST statements, leave the statements unstructured.
   */
  synthesizeFromCfgDiamonds(
    stmts: AstNode[],
    irf: IRFunction,
    insts: IRInstruction[],
    mapOperandFn: (op: any) => any,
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
        mapOperandFn,
      );
      if (!condNode) continue;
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
    // endAddr is exclusive (it is the end of the last instruction, i.e. the
    // next block's start), so a `<=` test would claim the successor block's
    // first statement for this block.
    const bb = blocks.find((b) =>
      addr === b.addr || (addr > b.addr && addr < b.endAddr)
    );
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

  private recoverCondition(
    insts: IRInstruction[],
    targetAddr: number,
    mapOperandFn: (op: any) => any,
  ): any | undefined {
    const candidates = insts
      .filter((ci) => ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp)
      .map((ci) => ({ ci, dist: Math.abs((ci.addr || 0) - targetAddr) }))
      .sort((a, b) => a.dist - b.dist)
      .map((x) => x.ci);

    for (const cmp of candidates) {
      const reconstructed = this.reconstructCondition(cmp, insts, mapOperandFn);
      if (reconstructed) return reconstructed;
    }

    return undefined;
  }

  private reconstructCondition(
    cmpInst: IRInstruction,
    insts: IRInstruction[],
    mapOperandFn: (op: any) => any,
  ): any {
    try {
      const conditions = new ConditionRecovery(insts, (op) => mapOperandFn(op));
      const idx = insts.findIndex((ci) => ci === cmpInst);
      if (idx < 0) return undefined;
      if (cmpInst.opcode === IROpcode.CJmp) {
        return conditions.branchFactAt(idx)?.condition;
      }
      for (let k = idx + 1; k <= Math.min(insts.length - 1, idx + 6); k++) {
        if (insts[k]?.opcode === IROpcode.CJmp) {
          return conditions.branchFactAt(k)?.condition;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}
