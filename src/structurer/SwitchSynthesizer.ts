import { IRBasicBlock, type IROperand } from "../ir/IR.ts";
import {
  AddrRange,
  AstKind,
  AstNode,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  type ExprNode,
  ExprStmtNode,
  GotoNode,
  LoopNode,
  LoopType,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { childStatementLists, isFunctionExit } from "../ast/AstTraversal.ts";
import { Logger } from "../utils/Logger.ts";
import type {
  SwitchExpressionFact,
  SwitchFact,
} from "../analysis/FunctionFacts.ts";

export interface SwitchSynthContext {
  mapOperandFn: (op: IROperand) => ExprNode;
}

interface BlockStatements {
  startIdx: number;
  endIdx: number;
  statements: AstNode[];
}

export class SwitchSynthesizer {
  private log = new Logger("SwitchSynthesizer");

  synthesizeSwitches(
    stmts: AstNode[],
    facts: SwitchFact[],
    ctx: SwitchSynthContext,
  ): boolean {
    if (facts.length === 0) return false;
    const byBlock = this.indexStatements(stmts, this.blocksFromFacts(facts));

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
        byBlock,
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

      const joinAddr = fact.joinBlock?.addr;
      // A forward join is safe to express with break only when every
      // continuing arm goes there directly. A dispatch loop instead keeps
      // its back edges and side exits explicit.
      const backEdge = joinAddr !== undefined && joinAddr <= fact.switchOp.addr;
      if (
        fact.joinBlock && !backEdge &&
        [...fact.caseBlocks.values(), fact.defaultBlock].some(
          (arm) =>
            arm && arm !== fact.joinBlock &&
            [...arm.successors].some((target) => target !== fact.joinBlock),
        )
      ) continue;
      const owned = new Set<AstNode>();
      const readCase = (target: number, arm?: IRBasicBlock) => {
        const body = this.statementsForCase(byBlock, target, joinAddr);
        for (const stmt of body) owned.add(stmt);
        if (backEdge && arm) {
          const last = arm.instructions.at(-1);
          const fallthrough = last?.fail ??
            (arm.successors.size === 1
              ? [...arm.successors][0].addr
              : undefined);
          if (
            last && fallthrough !== undefined &&
            !(body.at(-1) instanceof GotoNode) &&
            !isFunctionExit(body.at(-1))
          ) {
            body.push(new GotoNode([last.addr, last.endAddr], fallthrough));
          }
        } else if (joinAddr !== undefined) {
          this.normalizeCaseTerminator(body, joinAddr);
          this.addBreakIfNeeded(body, joinAddr);
        }
        return body;
      };
      const cases: SwitchCase[] = [];
      const casesByTarget = new Map<number, number[]>();
      for (const item of fact.switchOp.cases) {
        const values = casesByTarget.get(item.jump) || [];
        values.push(item.value);
        casesByTarget.set(item.jump, values);
      }
      const groups = Array.from(casesByTarget.entries()).sort((a, b) =>
        Math.min(...a[1]) - Math.min(...b[1])
      );
      for (const [target, rawValues] of groups) {
        const values = rawValues.slice().sort((a, b) => a - b);
        const body = readCase(target, fact.caseBlocks.get(target));
        for (let i = 0; i < values.length; i++) {
          const caseBody = i === values.length - 1 ? body : [];
          const range = this.rangeForStatements(caseBody, target);
          cases.push(
            new SwitchCase(
              range,
              values[i],
              new BlockNode(range, caseBody),
            ),
          );
        }
      }

      const defaultAddr = fact.defaultBlock?.addr;
      if (defaultAddr !== undefined && defaultAddr !== joinAddr) {
        const body = readCase(defaultAddr, fact.defaultBlock);
        if (body.length > 0) {
          cases.push(
            new SwitchCase(
              this.rangeForStatements(body, defaultAddr),
              "default",
              new BlockNode(this.rangeForStatements(body, defaultAddr), body),
            ),
          );
        }
      }

      // A join or a cold continuation may lie between case entries in
      // address order. Only consume statements actually emitted in an arm.
      const outside = stmts.slice(stmtRegion.startIdx, stmtRegion.endIdx + 1)
        .filter((stmt) => !owned.has(stmt));
      if (!backEdge && outside.length && outside[0].addrRange[0] !== joinAddr) {
        continue;
      }
      const switchEnd = joinAddr ?? cases.reduce(
        (end, item) => Math.max(end, item.addrRange[1]),
        bb.endAddr,
      );
      const switchNode = new SwitchNode(
        [fact.switchOp.addr, switchEnd],
        expr,
        cases,
      );
      stmts.splice(
        stmtRegion.startIdx,
        stmtRegion.endIdx - stmtRegion.startIdx + 1,
        switchNode,
        ...outside,
      );
      const dispatch = fact.expression.dispatchAddrs;
      for (let i = stmtRegion.startIdx - 1; i >= 0; i--) {
        const stmt = stmts[i];
        const address = stmt.addrRange[0];
        if (
          (address === fact.switchOp.addr && stmt instanceof ExprStmtNode &&
            stmt.expr instanceof CallExpr && stmt.expr.branchTargets) ||
          dispatch?.has(address)
        ) stmts.splice(i, 1);
      }
      this.wrapDispatchLoopIfNeeded(
        stmts,
        stmts.indexOf(switchNode),
        switchNode,
      );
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
      if (fact.joinBlock) {
        blocks.set(fact.joinBlock.addr, fact.joinBlock);
      }
      if (fact.defaultBlock) {
        blocks.set(fact.defaultBlock.addr, fact.defaultBlock);
      }
      for (const block of fact.caseBlocks.values()) {
        blocks.set(block.addr, block);
      }
    }
    return Array.from(blocks.values()).sort((a, b) => a.addr - b.addr);
  }

  private indexStatements(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
  ): Map<number, BlockStatements> {
    const byBlock = new Map<number, BlockStatements>();
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      const addr = stmt.addrRange[0];
      if (addr === 0) continue;
      // When ranges overlap or share an endpoint, prefer the latest start.
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j];
        if (!(addr >= block.addr && addr < block.endAddr)) continue;
        const entry = byBlock.get(block.addr);
        if (entry) {
          entry.endIdx = i;
          entry.statements.push(stmt);
        } else {
          byBlock.set(block.addr, {
            startIdx: i,
            endIdx: i,
            statements: [stmt],
          });
        }
        break;
      }
    }
    return byBlock;
  }

  private findStatementRegion(
    byBlock: ReadonlyMap<number, BlockStatements>,
    regionTargets: Set<number>,
  ): { startIdx: number; endIdx: number } | undefined {
    let startIdx = Infinity;
    let endIdx = -1;
    for (const target of regionTargets) {
      const entry = byBlock.get(target);
      if (!entry) continue;
      startIdx = Math.min(startIdx, entry.startIdx);
      endIdx = Math.max(endIdx, entry.endIdx);
    }
    return endIdx >= 0 ? { startIdx, endIdx } : undefined;
  }

  private statementsForCase(
    byBlock: ReadonlyMap<number, BlockStatements>,
    caseAddr: number,
    joinAddr?: number,
  ): AstNode[] {
    if (caseAddr === joinAddr) return [];
    const stmts = byBlock.get(caseAddr)?.statements ?? [];
    return joinAddr !== undefined && joinAddr > caseAddr
      ? stmts.filter((stmt) => !(stmt.addrRange[0] >= joinAddr))
      : stmts.slice();
  }

  private addBreakIfNeeded(stmts: AstNode[], joinAddr: number): void {
    const last = stmts[stmts.length - 1];
    if (
      last && (last.kind === AstKind.Break ||
        last.kind === AstKind.Continue ||
        last.kind === AstKind.Goto ||
        isFunctionExit(last))
    ) {
      return;
    }
    // No instruction performs this break: anchor it where the case body
    // ends so it neither leaks the join address nor precedes the body.
    const at = last ? last.addrRange[1] : joinAddr;
    stmts.push(new BreakNode([at, at]));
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
    for (const child of childStatementLists(node)) {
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
      for (const child of childStatementLists(stmt)) {
        this.replaceGotosToContinue(child, target);
      }
    }
  }

  private recoverSwitchExpr(
    fact: SwitchExpressionFact,
    bb: IRBasicBlock,
    ctx: SwitchSynthContext,
  ): AstNode | undefined {
    if (fact.operand) {
      const mapped = ctx.mapOperandFn(fact.operand);
      if (mapped && !this.isMalformedSwitchExpr(mapped)) {
        return mapped;
      }
    }
    if (fact.register) {
      return new VarRefExpr([bb.addr, bb.endAddr], fact.register);
    }
    return undefined;
  }

  private isMalformedSwitchExpr(expr: ExprNode): boolean {
    if (expr?.kind === AstKind.VarRef) {
      return (expr as VarRefExpr).name.includes("[") ||
        (expr as VarRefExpr).name.includes("]");
    }
    return false;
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
