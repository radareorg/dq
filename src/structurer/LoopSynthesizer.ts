// src/structurer/LoopSynthesizer.ts
// Extracted from Structurer.ts - handles loop synthesis from IR patterns

import { IRInstruction } from "../ir/IR.js";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  LoopNode,
  LoopType,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { stackSlotFromBaseOffset, StackSlotNameMap } from "./StackSlot.js";
import { ConditionRecovery } from "../analysis/ConditionRecovery.js";

export interface LoopInfo {
  blocks?: Set<number> | number[];
  blockRanges?: Array<{ addr: number; endAddr: number }>;
  header?: number;
  tail?: number;
  initInst?: IRInstruction;
  condInst?: IRInstruction;
  conditionInverted?: boolean;
  iterInst?: IRInstruction;
  initLocationKey?: string;
  iterLocationKey?: string;
  confidence?: "high" | "medium" | "low";
  missingFacts?: string[];
}

export interface LoopSynthContext {
  currentInsts: IRInstruction[];
  localVarMap: StackSlotNameMap;
  mapExprFn: (expr: any) => any;
  mapOperandFn: (op: any) => any;
  mapInstructionFn: (inst: IRInstruction) => any;
}

/**
 * Synthesizes loop AST nodes from IR loop recovery information.
 */
export class LoopSynthesizer {
  private log = new Logger("LoopSynthesizer");

  /**
   * Synthesize LoopNode AST entries from loop recovery information.
   * Returns the loop variable name if one was identified.
   */
  synthesizeLoops(
    stmts: AstNode[],
    loops: LoopInfo[],
    ctx: LoopSynthContext,
  ): string | undefined {
    if (!loops || loops.length === 0) return undefined;

    let loopVarNameGlobal: string | undefined;

    for (const loop of loops) {
      const result = this.synthesizeLoop(stmts, loop, ctx);
      if (result?.loopVarName) loopVarNameGlobal = result.loopVarName;
    }

    return loopVarNameGlobal;
  }

  private synthesizeLoop(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): { loopVarName?: string } | undefined {
    try {
      if (!loop || !loop.blocks) return undefined;
      if (!this.hasCompleteLoopFacts(loop)) {
        this.log.debug(
          `Skipping loop synthesis @0x${
            (loop.header || 0).toString(16)
          }: missing ${loop.missingFacts?.join(",") || "facts"}`,
        );
        return undefined;
      }

      const lb = loop.blocks instanceof Set
        ? Array.from(loop.blocks)
        : (loop.blocks || []);
      if (lb.length === 0) return undefined;

      const minAddr = Math.min(...lb);
      const maxAddr = Math.max(...lb);

      const region = this.findLoopStatementRegion(
        stmts,
        loop,
      );
      if (!region) return undefined;
      const { firstIdx, lastIdx, indices } = region;
      if (this.rangeContainsSwitch(stmts, firstIdx, lastIdx)) {
        this.log.debug("Skipping loop synthesis over recovered switch");
        return undefined;
      }

      // Build loop components
      let initNode = this.buildInitNode(stmts, loop, ctx, minAddr);
      let condNode = this.buildCondNode(loop, ctx, minAddr, maxAddr);
      let iterNode = this.buildIterNode(stmts, loop, ctx);
      if (!initNode || !condNode || !iterNode) {
        this.log.debug(
          `Skipping loop synthesis @0x${
            (loop.header || minAddr).toString(16)
          }: fact mapping failed`,
        );
        return undefined;
      }

      // Build loop body
      const bodyStmts = this.buildLoopBody(
        stmts,
        indices,
        loop,
      );

      const addrRange: [number, number] = [
        loop.header || minAddr,
        loop.tail || maxAddr,
      ];
      const bodyNode = new BlockNode(addrRange, bodyStmts);

      const lnode = new LoopNode(
        addrRange,
        LoopType.For,
        initNode,
        condNode,
        iterNode,
        bodyNode,
      );

      // Replace statements with loop node
      for (const idx of [...indices].sort((a, b) => b - a)) {
        stmts.splice(idx, 1);
      }
      stmts.splice(firstIdx, 0, lnode);

      return {};
    } catch (e) {
      this.log.debug("Loop synthesis failed: " + e);
      return undefined;
    }
  }

  private hasCompleteLoopFacts(loop: LoopInfo): boolean {
    return loop.confidence === "high" &&
      !!loop.initInst &&
      !!loop.condInst &&
      !!loop.iterInst;
  }

  private findLoopStatementRegion(
    stmts: AstNode[],
    loop: LoopInfo,
  ): { firstIdx: number; lastIdx: number; indices: number[] } | undefined {
    const ranges = loop.blockRanges || [];
    if (ranges.length === 0) return undefined;
    const controlAddrs = new Set(
      [loop.initInst?.addr, loop.condInst?.addr, loop.iterInst?.addr]
        .filter((addr): addr is number => typeof addr === "number"),
    );

    const idx: number[] = [];
    for (let si = 0; si < stmts.length; si++) {
      const start = stmts[si]?.addrRange?.[0];
      if (
        typeof start === "number" &&
        (controlAddrs.has(start) ||
          ranges.some((r) => start >= r.addr && start < r.endAddr))
      ) {
        idx.push(si);
      }
    }
    if (idx.length === 0) return undefined;

    const firstIdx = Math.min(...idx);
    const lastIdx = Math.max(...idx);
    return { firstIdx, lastIdx, indices: idx };
  }

  private buildInitNode(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
    _minAddr: number,
  ): AstNode | undefined {
    if (!loop.initInst) return undefined;

    const idx = stmts.findIndex(
      (s: any) => s && s.addrRange && s.addrRange[0] === loop.initInst!.addr,
    );
    const fromFact = this.buildInitNodeFromFact(loop, ctx);
    if (fromFact) return fromFact;
    if (idx >= 0) return stmts[idx];
    return ctx.mapInstructionFn(loop.initInst);
  }

  private buildInitNodeFromFact(
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.initInst) return undefined;
    const target = this.varForLocationKey(loop.initLocationKey, ctx);
    const value = loop.initInst.operands?.[1];
    if (!target || value === undefined) return undefined;
    return new AssignmentNode(
      [loop.initInst.addr, loop.initInst.endAddr],
      target,
      ctx.mapOperandFn(value),
    );
  }

  private buildCondNode(
    loop: LoopInfo,
    ctx: LoopSynthContext,
    minAddr: number,
    maxAddr: number,
  ): AstNode | undefined {
    const branchCond = this.buildBranchCondNode(loop, ctx);
    if (branchCond) return branchCond;

    if (loop.condInst) {
      try {
        if ((loop.condInst as any).expr && (loop.condInst as any).expr.src) {
          return ctx.mapExprFn((loop.condInst as any).expr.src);
        }
        return ctx.mapInstructionFn(loop.condInst);
      } catch (e) {
        return ctx.mapInstructionFn(loop.condInst);
      }
    }

    return undefined;
  }

  private buildBranchCondNode(
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.condInst) return undefined;
    const idx = ctx.currentInsts.findIndex((inst) => inst === loop.condInst);
    if (idx < 0) return undefined;

    const recovery = new ConditionRecovery(
      ctx.currentInsts,
      (op: any) => ctx.mapOperandFn(op),
    );
    const fact = recovery.branchFactAt(idx);
    if (!fact) return undefined;
    return loop.conditionInverted
      ? recovery.invertCondition(fact.condition)
      : fact.condition;
  }

  private buildIterNode(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.iterInst) return undefined;
    const fromFact = this.buildIterNodeFromFact(loop, ctx);
    if (fromFact) return fromFact;

    const idx = stmts.findIndex(
      (s: any) => s && s.addrRange && s.addrRange[0] === loop.iterInst!.addr,
    );
    if (idx >= 0 && stmts[idx].kind === AstKind.Assignment) return stmts[idx];

    const mapped = ctx.mapInstructionFn(loop.iterInst);
    if (mapped?.kind === AstKind.Assignment) return mapped;
    return undefined;
  }

  private buildIterNodeFromFact(
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    const target = this.varForLocationKey(loop.iterLocationKey, ctx);
    if (!target || !loop.iterInst) return undefined;

    const mnemonic = String((loop.iterInst as any).mnemonic || "")
      .toLowerCase();
    const op = mnemonic === "dec" ? BinaryOperator.Sub : BinaryOperator.Add;
    return new AssignmentNode(
      [loop.iterInst.addr, loop.iterInst.endAddr],
      target,
      new BinaryExpr(
        [loop.iterInst.addr, loop.iterInst.endAddr],
        op,
        target,
        new ConstExpr([loop.iterInst.addr, loop.iterInst.endAddr], 1),
      ),
    );
  }

  private varForLocationKey(
    key: string | undefined,
    ctx: LoopSynthContext,
  ): VarRefExpr | undefined {
    if (!key) return undefined;
    if (key.startsWith("reg:")) {
      return new VarRefExpr([0, 0], key.slice(4));
    }
    const match = key.match(/^mem:([^:]+):(-?\d+)$/);
    if (!match) return undefined;
    const slot = stackSlotFromBaseOffset(match[1], Number(match[2]));
    const name = slot ? ctx.localVarMap.getSlot(slot) : undefined;
    return name ? new VarRefExpr([0, 0], name) : undefined;
  }

  private buildLoopBody(
    stmts: AstNode[],
    indices: number[],
    loop: LoopInfo,
  ): AstNode[] {
    const bodyStmts: AstNode[] = [];

    for (const si of indices) {
      const s = stmts[si];
      const sa = s && (s as any).addrRange
        ? (s as any).addrRange[0]
        : undefined;

      // Skip loop control instructions
      if (loop.initInst && sa === loop.initInst.addr) continue;
      if (loop.condInst && sa === loop.condInst.addr) continue;
      if (loop.iterInst && sa === loop.iterInst.addr) continue;

      bodyStmts.push(s);
    }

    return bodyStmts;
  }

  private rangeContainsSwitch(
    stmts: AstNode[],
    firstIdx: number,
    lastIdx: number,
  ): boolean {
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (stmts[i]?.kind === AstKind.Switch) return true;
    }
    return false;
  }

  moveTrailingPrintfIntoLoop(_stmts: AstNode[]): void {}
}
