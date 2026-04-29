import { IRBasicBlock } from "../ir/IR.ts";
import {
  AddrRange,
  AstKind,
  AstNode,
  BlockNode,
  BreakNode,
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
import { Logger } from "../utils/Logger.ts";
import type {
  SwitchExpressionFact,
  SwitchFact,
} from "../analysis/FunctionFacts.ts";

export interface SwitchSynthContext {
  mapOperandFn: (op: any) => any;
}

export class SwitchSynthesizer {
  private log = new Logger("SwitchSynthesizer");

  synthesizeSwitches(
    stmts: AstNode[],
    facts: SwitchFact[],
    ctx: SwitchSynthContext,
  ): boolean {
    const blocks = this.blocksFromFacts(facts);

    for (const fact of facts) {
      const bb = fact.block;
      this.log.debug(
        `switch candidate @0x${
          bb.addr.toString(16)
        } cases=${fact.switchOp.cases.length} provenance=${
          fact.provenance.join(",") || "unknown"
        }`,
      );

      const stmtRegion = this.findStatementRegion(
        stmts,
        blocks,
        fact.regionTargets,
      );
      if (!stmtRegion) {
        this.log.debug("switch skipped: no statement region");
        continue;
      }

      const expr = this.recoverSwitchExpr(fact.expression, bb, ctx);
      if (!expr) {
        this.log.debug("switch skipped: no usable expression fact");
        continue;
      }

      const cases = fact.switchOp.cases
        .slice()
        .sort((a, b) => a.value - b.value)
        .map((c) => {
          const body = this.statementsForCase(
            stmts,
            blocks,
            c.jump,
            fact.joinBlock.addr,
          );
          this.normalizeCaseTerminator(body, fact.joinBlock.addr);
          this.addBreakIfNeeded(body, fact.joinBlock.addr);
          return new SwitchCase(
            this.rangeForStatements(body, c.jump),
            c.value,
            new BlockNode(this.rangeForStatements(body, c.jump), body),
          );
        });

      const defaultAddr = fact.defaultBlock?.addr;
      if (defaultAddr !== undefined) {
        const body = this.statementsForCase(
          stmts,
          blocks,
          defaultAddr,
          fact.joinBlock.addr,
        );
        if (body.length > 0) {
          this.normalizeCaseTerminator(body, fact.joinBlock.addr);
          this.addBreakIfNeeded(body, fact.joinBlock.addr);
          cases.push(
            new SwitchCase(
              this.rangeForStatements(body, defaultAddr),
              "default",
              new BlockNode(this.rangeForStatements(body, defaultAddr), body),
            ),
          );
        }
      }

      const switchNode = new SwitchNode(
        [bb.addr, fact.joinBlock.addr],
        expr,
        cases,
      );
      stmts.splice(
        stmtRegion.startIdx,
        stmtRegion.endIdx - stmtRegion.startIdx + 1,
        switchNode,
      );
      this.wrapDispatchLoopIfNeeded(stmts, stmtRegion.startIdx, switchNode);
      this.log.debug(
        `switch synthesized @0x${bb.addr.toString(16)} cases=${cases.length}`,
      );
      return true;
    }

    return false;
  }

  private blocksFromFacts(facts: SwitchFact[]): IRBasicBlock[] {
    const blocks = new Map<number, IRBasicBlock>();
    for (const fact of facts) {
      blocks.set(fact.block.addr, fact.block);
      blocks.set(fact.joinBlock.addr, fact.joinBlock);
      if (fact.defaultBlock) {
        blocks.set(fact.defaultBlock.addr, fact.defaultBlock);
      }
      for (const block of fact.caseBlocks.values()) {
        blocks.set(block.addr, block);
      }
    }
    return Array.from(blocks.values()).sort((a, b) => a.addr - b.addr);
  }

  private findStatementRegion(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
    regionTargets: Set<number>,
  ): { startIdx: number; endIdx: number } | undefined {
    const idx: number[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const blockAddr = this.findContainingBlockAddr(blocks, stmts[i]);
      if (blockAddr !== undefined && regionTargets.has(blockAddr)) {
        idx.push(i);
      }
    }
    if (!idx.length) return undefined;
    return { startIdx: Math.min(...idx), endIdx: Math.max(...idx) };
  }

  private statementsForCase(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
    caseAddr: number,
    joinAddr: number,
  ): AstNode[] {
    const out: AstNode[] = [];
    for (const stmt of stmts) {
      const block = this.findContainingBlock(blocks, stmt);
      if (!block || block.addr !== caseAddr) continue;
      if (joinAddr > caseAddr && stmt.addrRange[0] >= joinAddr) continue;
      out.push(stmt);
    }
    return out;
  }

  private addBreakIfNeeded(stmts: AstNode[], joinAddr: number): void {
    const last = stmts[stmts.length - 1];
    if (
      last && (last.kind === AstKind.Break ||
        last.kind === AstKind.Continue ||
        last.kind === AstKind.Goto ||
        last.kind === AstKind.Return)
    ) {
      return;
    }
    stmts.push(new BreakNode([joinAddr, joinAddr]));
  }

  private normalizeCaseTerminator(stmts: AstNode[], joinAddr: number): void {
    const last = stmts[stmts.length - 1];
    if (last?.kind !== AstKind.Goto) return;

    const gotoNode = last as GotoNode;
    if (gotoNode.target === joinAddr && joinAddr > last.addrRange[0]) {
      stmts[stmts.length - 1] = new BreakNode(last.addrRange);
    }
  }

  private wrapDispatchLoopIfNeeded(
    stmts: AstNode[],
    switchIdx: number,
    switchNode: SwitchNode,
  ): void {
    const target = this.dominantGotoTarget(switchNode);
    if (target === undefined) return;

    const headerIdx = this.findHeaderIndex(stmts, switchIdx, target);
    if (headerIdx < 0 || headerIdx > switchIdx) return;

    const body = stmts.slice(headerIdx, switchIdx + 1);
    this.replaceGotosToContinue(body, target);
    const loopNode = new LoopNode(
      [target, switchNode.addrRange[1]],
      LoopType.While,
      undefined,
      new ConstExpr([target, target], 1),
      undefined,
      new BlockNode([target, switchNode.addrRange[1]], body),
    );
    stmts.splice(headerIdx, switchIdx - headerIdx + 1, loopNode);
  }

  private dominantGotoTarget(switchNode: SwitchNode): number | undefined {
    const counts = new Map<number, number>();
    this.collectGotoTargets(switchNode, counts);
    return Array.from(counts.entries())
      .filter(([, count]) => count >= 8)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  }

  private collectGotoTargets(node: AstNode, counts: Map<number, number>): void {
    if (node.kind === AstKind.Goto) {
      const target = (node as GotoNode).target;
      counts.set(target, (counts.get(target) || 0) + 1);
      return;
    }
    for (const child of this.childStatementLists(node)) {
      for (const stmt of child) this.collectGotoTargets(stmt, counts);
    }
  }

  private findHeaderIndex(
    stmts: AstNode[],
    switchIdx: number,
    target: number,
  ): number {
    for (let i = switchIdx; i >= 0; i--) {
      const stmt = stmts[i];
      if (stmt.addrRange[0] <= target && target <= stmt.addrRange[1]) return i;
    }
    for (let i = 0; i <= switchIdx; i++) {
      if (stmts[i].addrRange[0] > target) return i;
    }
    return -1;
  }

  private replaceGotosToContinue(stmts: AstNode[], target: number): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.Goto && (stmt as GotoNode).target === target) {
        stmts[i] = new ContinueNode(stmt.addrRange);
        continue;
      }
      for (const child of this.childStatementLists(stmt)) {
        this.replaceGotosToContinue(child, target);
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

  private findContainingBlockAddr(
    blocks: IRBasicBlock[],
    stmt: AstNode,
  ): number | undefined {
    return this.findContainingBlock(blocks, stmt)?.addr;
  }

  private findContainingBlock(
    blocks: IRBasicBlock[],
    stmt: AstNode,
  ): IRBasicBlock | undefined {
    const addr = stmt.addrRange[0];
    if (addr === 0) return undefined;
    return blocks
      .filter((b) => addr >= b.addr && addr <= b.endAddr)
      .sort((a, b) => b.addr - a.addr)[0];
  }

  private recoverSwitchExpr(
    fact: SwitchExpressionFact,
    bb: IRBasicBlock,
    ctx: SwitchSynthContext,
  ): AstNode | undefined {
    if (fact.operand) {
      const mapped = ctx.mapOperandFn(fact.operand);
      if (mapped && !this.isMalformedSwitchExpr(mapped)) {
        return this.normalizeArgcVar(mapped);
      }
    }
    if (fact.register) {
      return new VarRefExpr(
        [bb.addr, bb.endAddr],
        this.normalizeReg(fact.register),
      );
    }
    return undefined;
  }

  private normalizeArgcVar(expr: any): any {
    if (expr?.kind === AstKind.VarRef) {
      const name = (expr as VarRefExpr).name;
      if (["w0", "x0", "r0", "eax"].includes(name)) {
        return new VarRefExpr(expr.addrRange || [0, 0], "argc");
      }
    }
    return expr;
  }

  private isMalformedSwitchExpr(expr: any): boolean {
    if (expr?.kind === AstKind.VarRef) {
      return (expr as VarRefExpr).name.includes("[") ||
        (expr as VarRefExpr).name.includes("]");
    }
    return false;
  }

  private normalizeReg(regName: string): string {
    if (["w0", "x0", "r0", "eax"].includes(regName)) return "argc";
    return regName;
  }

  private rangeForStatements(stmts: AstNode[], fallback: number): AddrRange {
    if (!stmts.length) return [fallback, fallback];
    let start = Number.MAX_SAFE_INTEGER;
    let end = 0;
    for (const stmt of stmts) {
      start = Math.min(start, stmt.addrRange[0]);
      end = Math.max(end, stmt.addrRange[1]);
    }
    return [start, end];
  }
}
