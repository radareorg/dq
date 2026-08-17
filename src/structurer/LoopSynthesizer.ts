// src/structurer/LoopSynthesizer.ts
// Extracted from Structurer.ts - handles loop synthesis from IR patterns

import { IRInstruction } from "../ir/IR.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ContinueNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { Logger } from "../utils/Logger.ts";
import { stackSlotFromBaseOffset, StackSlotNameMap } from "./StackSlot.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import type { LoopFact } from "../analysis/FunctionFacts.ts";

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
    loops: LoopFact[],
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
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): { loopVarName?: string } | undefined {
    try {
      const lb = Array.from(loop.blocks);
      if (lb.length === 0) return undefined;

      const region = this.findLoopStatementRegion(
        stmts,
        loop,
      );
      if (!region) return undefined;
      const { firstIdx, indices } = region;
      if (indices.some((idx) => stmts[idx]?.kind === AstKind.Loop)) {
        this.log.debug("Skipping counted loop over existing loop");
        return undefined;
      }
      if (this.rangeContainsSwitch(stmts, firstIdx, Math.max(...indices))) {
        this.log.debug("Skipping counted loop synthesis over recovered switch");
        return undefined;
      }

      // Build loop components
      let initNode = this.buildInitNode(stmts, loop, ctx);
      let condNode = this.buildCondNode(loop, ctx);
      let iterNode = this.buildIterNode(stmts, loop, ctx);
      if (!initNode || !condNode || !iterNode) {
        this.log.debug(
          `Skipping loop synthesis @0x${
            loop.header.toString(16)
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
      this.normalizeLoopContinues(bodyStmts, loop.header);

      const addrRange: [number, number] = [
        loop.header,
        loop.tail,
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

      // Replace statements with loop node. Statements interleaved in the
      // region that are not part of the loop (e.g. preheader setup between
      // the hoisted init instruction and the loop header) must stay in front
      // of the loop so their definitions keep dominating their uses.
      const indexSet = new Set(indices);
      let insertAt = firstIdx;
      for (let si = firstIdx; si <= Math.max(...indices); si++) {
        if (indexSet.has(si)) continue;
        const start = stmts[si]?.addrRange?.[0];
        if (typeof start === "number" && start < loop.header) insertAt++;
      }
      for (const idx of [...indices].sort((a, b) => b - a)) {
        stmts.splice(idx, 1);
      }
      stmts.splice(insertAt, 0, lnode);

      return {};
    } catch (e) {
      this.log.debug("Loop synthesis failed: " + e);
      return undefined;
    }
  }

  private findLoopStatementRegion(
    stmts: AstNode[],
    loop: LoopFact,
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
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    const idx = stmts.findIndex(
      (s: any) => s && s.addrRange && s.addrRange[0] === loop.initInst!.addr,
    );
    const fromFact = this.buildInitNodeFromFact(loop, ctx);
    if (fromFact) return fromFact;
    if (idx >= 0) return stmts[idx];
    return ctx.mapInstructionFn(loop.initInst);
  }

  private buildInitNodeFromFact(
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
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
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    const branchCond = this.buildBranchCondNode(loop, ctx);
    if (branchCond) return branchCond;

    try {
      if ((loop.condInst as any).expr && (loop.condInst as any).expr.src) {
        return ctx.mapExprFn((loop.condInst as any).expr.src);
      }
      return ctx.mapInstructionFn(loop.condInst);
    } catch (e) {
      return ctx.mapInstructionFn(loop.condInst);
    }
  }

  private buildBranchCondNode(
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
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
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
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
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    const target = this.varForLocationKey(loop.iterLocationKey, ctx);
    if (!target) return undefined;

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
    loop: LoopFact,
  ): AstNode[] {
    const bodyStmts: AstNode[] = [];

    for (const si of indices) {
      const s = stmts[si];
      const sa = s && (s as any).addrRange
        ? (s as any).addrRange[0]
        : undefined;

      // Skip loop control instructions
      if (sa === loop.initInst.addr) continue;
      if (sa === loop.condInst.addr) continue;
      if (sa === loop.iterInst.addr) continue;

      bodyStmts.push(s);
    }

    return bodyStmts;
  }

  private normalizeLoopContinues(stmts: AstNode[], loopHeader: number): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.Goto) {
        const jump = stmt as GotoNode;
        if (jump.target === loopHeader) {
          stmts[i] = new ContinueNode(stmt.addrRange);
        }
        continue;
      }
      for (const child of this.childStatementLists(stmt)) {
        this.normalizeLoopContinues(child, loopHeader);
      }
    }
  }

  private childStatementLists(node: AstNode): AstNode[][] {
    switch (node.kind) {
      case AstKind.Block:
        return [(node as BlockNode).statements];
      case AstKind.If: {
        const n = node as IfNode;
        return n.elseBlock
          ? [n.thenBlock.statements, n.elseBlock.statements]
          : [n.thenBlock.statements];
      }
      case AstKind.Loop:
        return [(node as LoopNode).body.statements];
      case AstKind.Switch:
        return (node as SwitchNode).cases.map((c) => c.body.statements);
      case AstKind.SwitchCase:
        return [(node as SwitchCase).body.statements];
      default:
        return [];
    }
  }

  private rangeContainsSwitch(
    stmts: AstNode[],
    firstIdx: number,
    lastIdx: number,
  ): boolean {
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (this.nodeContainsKind(stmts[i], AstKind.Switch)) return true;
    }
    return false;
  }

  private nodeContainsKind(
    node: AstNode | undefined,
    kind: AstKind,
  ): boolean {
    if (!node) return false;
    if (node.kind === kind) return true;
    for (const child of this.childStatementLists(node)) {
      if (child.some((stmt) => this.nodeContainsKind(stmt, kind))) return true;
    }
    return false;
  }

  moveTrailingPrintfIntoLoop(_stmts: AstNode[]): void {}
}
