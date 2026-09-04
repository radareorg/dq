// src/structurer/IfElseSynthesizer.ts
// Extracted from Structurer.ts - handles if/else synthesis from IR patterns

import { IRBasicBlock, IRFunction, IRInstruction, IROpcode } from "../ir/IR.ts";
import {
  AddrRange,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  cloneAst,
  ContinueNode,
  GotoNode,
  IfNode,
  LoopNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  UnaryExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import { Logger } from "../utils/Logger.ts";

/** Synthesizes if/else structures from CFG diamonds with condition facts. */
export class IfElseSynthesizer {
  private log = new Logger("IfElseSynthesizer");
  /**
   * Replace gotos into a short straight-line region that ends in a return or
   * throw
   * (the classic merged branch-arm tail: `goto L; ... L: B; return`) with
   * the region's statements themselves. This is tail duplication, so it
   * needs no single-entry proof; the fallthrough copy stays in place and
   * any copy left unreachable is pruned afterwards. Turns the goto/label
   * soup of merged call tails into plain structured arms.
   */
  inlineReturnRegions(stmts: AstNode[], maxStatements = 5): boolean {
    if (maxStatements <= 0) return false;
    maxStatements = Math.floor(maxStatements);
    let changed = false;
    for (let pass = 0; pass < 8; pass++) {
      const sites: Array<{ list: AstNode[]; idx: number }> = [];
      this.collectGotoSites(stmts, sites);
      // Resolve every region against the pristine list BEFORE splicing:
      // inlined copies break the address ordering the lookup relies on.
      const resolved = sites
        .map((site) => ({
          site,
          region: this.returnRegionAt(
            stmts,
            (site.list[site.idx] as GotoNode).target,
            maxStatements,
          ),
        }))
        .filter((entry): entry is typeof entry & { region: AstNode[] } =>
          entry.region !== undefined &&
          !entry.region.includes(entry.site.list[entry.site.idx])
        );
      let any = false;
      // Reverse order: splicing extra statements shifts later indices in
      // the same list.
      for (const { site, region } of resolved.reverse()) {
        // Tail duplication must copy: later passes rewrite nodes in place,
        // and one copy's rewrite must not leak into the others.
        site.list.splice(site.idx, 1, ...region.map((stmt) => cloneAst(stmt)));
        any = true;
        changed = true;
      }
      if (!any) break;
    }
    if (changed) this.pruneUnreachableTails(stmts);
    return changed;
  }

  /**
   * Loop-body counterpart of inlineReturnRegions: a goto into the tail of
   * its own loop body (statements that run and then fall into the latch)
   * is a branch arm ending in an implicit continue. Inline the tail plus
   * an explicit continue, then prune the copy left unreachable.
   */
  inlineLoopContinueRegions(stmts: AstNode[]): boolean {
    let changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === AstKind.Loop) {
        const body = (stmt as LoopNode).body.statements;
        changed = this.inlineContinueRegionsInBody(body) || changed;
        changed = this.inlineLoopContinueRegions(body) || changed;
        continue;
      }
      for (const child of this.childStatementLists(stmt)) {
        changed = this.inlineLoopContinueRegions(child) || changed;
      }
    }
    return changed;
  }

  private inlineContinueRegionsInBody(body: AstNode[]): boolean {
    const sites: Array<{ list: AstNode[]; idx: number }> = [];
    this.collectGotoSites(body, sites);
    let changed = false;
    for (const site of sites.reverse()) {
      const jump = site.list[site.idx] as GotoNode;
      const start = body.findIndex((s) =>
        typeof s.addrRange?.[0] === "number" && s.addrRange[0] >= jump.target
      );
      if (start < 0) continue;
      // The landing statement must be the globally nearest match (the
      // real target may be nested deeper) and not the goto's own list.
      if (
        this.nearestStatementAddr(body, jump.target) !==
          body[start].addrRange[0]
      ) {
        continue;
      }
      const region = body.slice(start);
      if (region.length === 0 || region.includes(jump)) continue;
      if (
        region.length > 4 ||
        region.some((s) =>
          s.kind !== AstKind.Assignment && s.kind !== AstKind.ExprStmt &&
          s.kind !== AstKind.VariableDecl
        )
      ) {
        continue;
      }
      site.list.splice(
        site.idx,
        1,
        ...region,
        new ContinueNode(jump.addrRange),
      );
      changed = true;
    }
    if (changed) this.pruneUnreachableTails(body);
    return changed;
  }

  /**
   * A goto at the tail of an if-arm that targets the statement directly
   * following the if is plain fallthrough: drop it.
   */
  dropFallthroughGotos(stmts: AstNode[]): boolean {
    let changed = false;
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.If) {
        const nextAddr = stmts[i + 1]?.addrRange?.[0];
        const node = stmt as IfNode;
        for (const arm of [node.thenBlock, node.elseBlock]) {
          const list = arm?.statements;
          const last = list?.[list.length - 1];
          if (
            last?.kind === AstKind.Goto &&
            typeof nextAddr === "number" &&
            (last as GotoNode).target === nextAddr
          ) {
            list!.pop();
            changed = true;
          }
        }
      }
      for (const child of this.childStatementLists(stmt)) {
        changed = this.dropFallthroughGotos(child) || changed;
      }
    }
    return changed;
  }

  private collectGotoSites(
    stmts: AstNode[],
    out: Array<{ list: AstNode[]; idx: number }>,
  ): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.Goto) {
        out.push({ list: stmts, idx: i });
        continue;
      }
      for (const child of this.childStatementLists(stmt)) {
        this.collectGotoSites(child, out);
      }
    }
  }

  /**
   * Contiguous run of simple statements starting at the statement with the
   * given address and ending in a return. The destination can be in any
   * nested statement list, allowing a goto in one branch to duplicate a tiny
   * terminal tail from an enclosing branch. Returns undefined when the target
   * is missing or ambiguous, the run hits control flow first, or the region is
   * too long to duplicate readably.
   */
  private returnRegionAt(
    stmts: AstNode[],
    target: number,
    maxStatements: number,
  ): AstNode[] | undefined {
    const landing = this.findLandingStatement(stmts, target);
    if (!landing) return undefined;
    const out: AstNode[] = [];
    let cost = 0;
    for (
      let i = landing.index;
      i < landing.list.length && cost < maxStatements;
      i++
    ) {
      const s = landing.list[i];
      const statementCost = this.statementTreeSize(s);
      if (cost + statementCost > maxStatements) return undefined;
      out.push(s);
      cost += statementCost;
      if (s.kind === AstKind.Return || s.kind === AstKind.Throw) return out;
      if (
        s.kind !== AstKind.Assignment &&
        s.kind !== AstKind.ExprStmt &&
        s.kind !== AstKind.VariableDecl &&
        (s.kind !== AstKind.If || this.containsNonlocalControl(s))
      ) {
        return undefined;
      }
    }
    return undefined;
  }

  /** Count nested statements so one large structured node cannot evade caps. */
  private statementTreeSize(node: AstNode): number {
    return 1 + this.childStatementLists(node).reduce(
      (total, list) =>
        total + list.reduce(
          (sum, statement) => sum + this.statementTreeSize(statement),
          0,
        ),
      0,
    );
  }

  /** A duplicated straight-line tail cannot carry context-sensitive jumps. */
  private containsNonlocalControl(node: AstNode): boolean {
    if (
      node.kind === AstKind.Goto || node.kind === AstKind.Break ||
      node.kind === AstKind.Continue
    ) {
      return true;
    }
    return this.childStatementLists(node).some((list) =>
      list.some((statement) => this.containsNonlocalControl(statement))
    );
  }

  /** Nearest unambiguous statement at or after an address, at any depth. */
  private findLandingStatement(
    stmts: AstNode[],
    target: number,
  ): { list: AstNode[]; index: number } | undefined {
    let best:
      | { list: AstNode[]; index: number; addr: number; depth: number }
      | undefined;
    let ambiguous = false;

    const walk = (list: AstNode[], depth: number): void => {
      for (let index = 0; index < list.length; index++) {
        const stmt = list[index];
        const addr = stmt.addrRange?.[0];
        if (typeof addr === "number" && addr >= target) {
          if (
            !best || addr < best.addr ||
            (addr === best.addr && depth > best.depth)
          ) {
            best = { list, index, addr, depth };
            ambiguous = false;
          } else if (addr === best.addr && depth === best.depth) {
            ambiguous = true;
          }
        }
        for (const child of this.childStatementLists(stmt)) {
          walk(child, depth + 1);
        }
      }
    };
    walk(stmts, 0);
    return best && !ambiguous
      ? { list: best.list, index: best.index }
      : undefined;
  }

  /** Smallest statement start address >= target across ALL nesting. */
  private nearestStatementAddr(
    stmts: AstNode[],
    target: number,
  ): number | undefined {
    let best: number | undefined;
    const walk = (list: AstNode[]): void => {
      for (const stmt of list) {
        const addr = stmt.addrRange?.[0];
        if (
          typeof addr === "number" && addr >= target &&
          (best === undefined || addr < best)
        ) {
          best = addr;
        }
        for (const child of this.childStatementLists(stmt)) walk(child);
      }
    };
    walk(stmts);
    return best;
  }

  /**
   * Remove top-level statements that follow a return or goto and are not
   * the target of any remaining goto: leftovers of inlined regions.
   */
  private pruneUnreachableTails(stmts: AstNode[]): void {
    const targets = new Set<number>();
    const collectTargets = (list: AstNode[]): void => {
      for (const stmt of list) {
        if (stmt.kind === AstKind.Goto) {
          targets.add((stmt as GotoNode).target);
          continue;
        }
        for (const child of this.childStatementLists(stmt)) {
          collectTargets(child);
        }
      }
    };
    collectTargets(stmts);

    // A goto lands on the FIRST statement at or after its target (exact
    // addresses may belong to folded instructions), so mark entry
    // statements by identity, not by address equality.
    const entryStmts = new Set<AstNode>();
    for (const target of targets) {
      const landing = this.findLandingStatement(stmts, target);
      if (landing) entryStmts.add(landing.list[landing.index]);
    }

    const pruneList = (list: AstNode[]): void => {
      for (const stmt of list) {
        for (const child of this.childStatementLists(stmt)) pruneList(child);
      }

      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        if (
          prev.kind !== AstKind.Return && prev.kind !== AstKind.Throw &&
          prev.kind !== AstKind.Goto &&
          prev.kind !== AstKind.Continue && prev.kind !== AstKind.Break
        ) {
          continue;
        }
        const stmt = list[i];
        const addr = stmt.addrRange?.[0];
        if (
          typeof addr !== "number" || addr <= 0 || entryStmts.has(stmt)
        ) {
          continue;
        }
        list.splice(i, 1);
        i--;
      }
    };
    pruneList(stmts);
  }

  /** Structure forward skips inside recovered loop bodies before latch cleanup. */
  synthesizeForwardBranchesInLoops(
    stmts: AstNode[],
    allowBooleanConditions = false,
  ): boolean {
    let changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === AstKind.Loop) {
        changed = this.synthesizeForwardBranches(
          (stmt as LoopNode).body.statements,
          allowBooleanConditions,
        ) || changed;
        continue;
      }
      for (const child of this.childStatementLists(stmt)) {
        changed = this.synthesizeForwardBranchesInLoops(
          child,
          allowBooleanConditions,
        ) || changed;
      }
    }
    return changed;
  }

  /**
   * Structure a forward conditional skip:
   *
   *   if (cond) goto join;      if (!cond) {
   *   skipped statements;  ->      skipped statements;
   *   join:                    }
   *
   * This also covers the common early-return shape emitted by optimized code.
   * Only single-entry, top-level forward regions are changed.
   */
  synthesizeForwardBranches(
    stmts: AstNode[],
    allowBooleanConditions = false,
  ): boolean {
    let changed = false;

    for (const stmt of stmts) {
      for (const child of this.childStatementLists(stmt)) {
        changed = this.synthesizeForwardBranches(
          child,
          allowBooleanConditions,
        ) || changed;
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.If) {
        const conditional = stmt as IfNode;
        const thenStatements = conditional.thenBlock.statements;
        const tail = thenStatements.at(-1);
        if (
          !conditional.elseBlock && thenStatements.length > 1 &&
          tail?.kind === AstKind.Goto
        ) {
          const target = (tail as GotoNode).target;
          const exactTargetIdx = stmts.findIndex((candidate, idx) =>
            idx > i && candidate.addrRange[0] === target
          );
          const landing = exactTargetIdx >= 0
            ? undefined
            : this.findLandingStatement(stmts, target);
          const targetIdx = exactTargetIdx >= 0
            ? exactTargetIdx
            : landing?.list === stmts
            ? landing.index
            : -1;
          if (targetIdx > i + 1) {
            const firstElseAddr = stmts[i + 1].addrRange[0];
            if (
              !this.hasExternalEntry(
                stmts,
                i + 1,
                targetIdx,
                firstElseAddr,
                target,
              )
            ) {
              const elseStatements = stmts.slice(i + 1, targetIdx);
              const elseRange = this.rangeForStatements(elseStatements);
              thenStatements.pop();
              conditional.elseBlock = new BlockNode(
                elseRange,
                elseStatements,
              );
              conditional.addrRange = [
                conditional.addrRange[0],
                elseRange[1],
              ];
              stmts.splice(i + 1, targetIdx - i - 1);
              changed = true;
              this.synthesizeForwardBranches(
                thenStatements,
                allowBooleanConditions,
              );
              this.synthesizeForwardBranches(
                elseStatements,
                allowBooleanConditions,
              );
            }
          }
        }
      }
      const branch = this.singleGotoBranch(stmt);
      if (!branch || branch.target <= stmt.addrRange[0]) continue;

      const targetIdx = stmts.findIndex((candidate, idx) =>
        idx > i && candidate.addrRange[0] >= branch.target
      );
      if (targetIdx <= i + 1) continue;

      const firstBodyAddr = stmts[i + 1].addrRange[0];
      if (
        this.hasExternalEntry(
          stmts,
          i + 1,
          targetIdx,
          firstBodyAddr,
          branch.target,
        )
      ) {
        continue;
      }

      const condition = this.invertCondition(
        (stmt as IfNode).condition,
        allowBooleanConditions,
      );
      if (!condition) continue;

      const body = stmts.slice(i + 1, targetIdx);
      const bodyRange = this.rangeForStatements(body);
      const replacement = new IfNode(
        [stmt.addrRange[0], bodyRange[1]],
        condition,
        new BlockNode(bodyRange, body),
      );
      stmts.splice(i, targetIdx - i, replacement);
      changed = true;
      // The body just moved into a fresh block; forward skips nested inside it
      // (guard clauses that were siblings a moment ago) still need structuring.
      this.synthesizeForwardBranches(
        replacement.thenBlock.statements,
        allowBooleanConditions,
      );
    }

    return changed;
  }

  /**
   * Structure guards that escape a nested if-arm. VM bytecode commonly uses
   * this shape, while native CFG recovery has stronger region information and
   * must not be changed by this address-based fallback.
   */
  synthesizeEscapingArmBranches(stmts: AstNode[]): boolean {
    let changed = false;
    for (let index = 0; index < stmts.length; index++) {
      const stmt = stmts[index];
      for (const child of this.childStatementLists(stmt)) {
        changed = this.synthesizeEscapingArmBranches(child) || changed;
        const continuation = stmts[index + 1]?.addrRange?.[0];
        if (stmt.kind === AstKind.If && typeof continuation === "number") {
          changed = this.synthesizeEscapingArmBranchesTo(
            child,
            continuation,
          ) || changed;
        }
      }
    }
    return changed;
  }

  /**
   * Turn a conditional jump from an if-arm to its enclosing continuation into
   * a guard around the remaining arm statements. Processing from the end
   * preserves multiple guards that share the same continuation.
   */
  private synthesizeEscapingArmBranchesTo(
    stmts: AstNode[],
    continuation: number,
  ): boolean {
    let changed = false;
    for (let index = stmts.length - 1; index >= 0; index--) {
      const stmt = stmts[index];
      if (stmt.kind === AstKind.If) {
        const conditional = stmt as IfNode;
        const thenStatements = conditional.thenBlock.statements;
        const tail = thenStatements.at(-1);
        if (
          !conditional.elseBlock && thenStatements.length > 1 &&
          tail?.kind === AstKind.Goto &&
          (tail as GotoNode).target === continuation
        ) {
          const fallthrough = stmts.slice(index + 1);
          if (
            fallthrough.length === 0 ||
            !this.hasExternalEntry(
              stmts,
              index + 1,
              stmts.length,
              fallthrough[0].addrRange[0],
              continuation,
            )
          ) {
            thenStatements.pop();
            if (fallthrough.length > 0) {
              const range = this.rangeForStatements(fallthrough);
              conditional.elseBlock = new BlockNode(range, fallthrough);
              conditional.addrRange = [conditional.addrRange[0], range[1]];
              stmts.splice(index + 1, fallthrough.length);
            }
            changed = true;
          }
        }
      }
      const branch = this.singleGotoBranch(stmt);
      if (!branch || branch.target !== continuation) continue;

      const body = stmts.slice(index + 1);
      if (body.length === 0) {
        stmts.splice(index, 1);
        changed = true;
        continue;
      }
      if (
        this.hasExternalEntry(
          stmts,
          index + 1,
          stmts.length,
          body[0].addrRange[0],
          continuation,
        )
      ) {
        continue;
      }
      const condition = this.invertCondition(
        (stmt as IfNode).condition,
        true,
      );
      if (!condition) continue;
      const range = this.rangeForStatements(body);
      const replacement = new IfNode(
        [stmt.addrRange[0], range[1]],
        condition,
        new BlockNode(range, body),
      );
      stmts.splice(index, stmts.length - index, replacement);
      changed = true;
    }
    return changed;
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
      case AstKind.Try: {
        const n = node as TryNode;
        return [
          n.tryBlock.statements,
          ...(n.catchBlock ? [n.catchBlock.statements] : []),
          ...(n.finallyBlock ? [n.finallyBlock.statements] : []),
        ];
      }
      default:
        return [];
    }
  }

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
      if (!join || join === succs[0] || join === succs[1]) {
        this.log.debug(
          `diamond @0x${bb.addr.toString(16)} has no distinct common join`,
        );
        continue;
      }

      const ordered = this.orderBranchSuccessors(bb, succs);
      const thenBlocks = this.collectBlocksUntil(ordered.thenBlock, join, bb);
      const elseBlocks = this.collectBlocksUntil(ordered.elseBlock, join, bb);
      if (!thenBlocks.size || !elseBlocks.size) {
        this.log.debug(
          `diamond @0x${bb.addr.toString(16)} has an empty arm`,
        );
        continue;
      }
      if (this.setsOverlap(thenBlocks, elseBlocks)) {
        this.log.debug(
          `diamond @0x${bb.addr.toString(16)} has overlapping arms`,
        );
        continue;
      }

      const region = this.findStatementRegion(
        stmts,
        blocks,
        thenBlocks,
        elseBlocks,
      );
      if (!region) {
        this.log.debug(
          `diamond @0x${
            bb.addr.toString(16)
          } has no contiguous statement region`,
        );
        continue;
      }

      const branchInst = bb.instructions.find(
        (inst) => inst.opcode === IROpcode.CJmp,
      );
      const condNode = branchInst
        ? this.reconstructCondition(branchInst, insts, mapOperandFn)
        : this.recoverCondition(insts, bb.addr, mapOperandFn);
      if (!condNode) {
        this.log.debug(
          `diamond @0x${bb.addr.toString(16)} has no recovered condition`,
        );
        continue;
      }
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
      // The dispatch branch lives in the predecessor block, outside the
      // then/else regions: consume its raw `if (c) goto` statement or the
      // later forward-skip pass wraps the diamond in a contradictory if.
      if (branchInst) {
        const branchIdx = stmts.findIndex(
          (s) =>
            s !== ifNode &&
            s.addrRange?.[0] === branchInst.addr &&
            (this.singleGotoBranch(s) !== undefined ||
              s.kind === AstKind.Goto),
        );
        if (branchIdx >= 0) stmts.splice(branchIdx, 1);
      }
      return true;
    }

    return false;
  }

  private hasConditionalJump(bb: IRBasicBlock): boolean {
    return bb.instructions.some((inst) => inst.opcode === IROpcode.CJmp);
  }

  private singleGotoBranch(stmt: AstNode): GotoNode | undefined {
    if (stmt.kind !== AstKind.If) return undefined;
    const node = stmt as IfNode;
    if (node.elseBlock || node.thenBlock.statements.length !== 1) {
      return undefined;
    }
    const only = node.thenBlock.statements[0];
    return only.kind === AstKind.Goto ? only as GotoNode : undefined;
  }

  private invertCondition(
    condition: AstNode,
    allowBooleanConditions = false,
  ): AstNode | undefined {
    if (
      condition instanceof UnaryExpr &&
      condition.op === UnaryOperator.LogicalNot
    ) {
      return condition.operand;
    }
    if (!(condition instanceof BinaryExpr)) {
      if (!allowBooleanConditions) return undefined;
      return new UnaryExpr(
        condition.addrRange,
        UnaryOperator.LogicalNot,
        condition as any,
      );
    }
    const inverse: Partial<Record<BinaryOperator, BinaryOperator>> = {
      [BinaryOperator.Eq]: BinaryOperator.Ne,
      [BinaryOperator.Ne]: BinaryOperator.Eq,
      [BinaryOperator.StrictEq]: BinaryOperator.StrictNe,
      [BinaryOperator.StrictNe]: BinaryOperator.StrictEq,
      [BinaryOperator.Lt]: BinaryOperator.Ge,
      [BinaryOperator.Le]: BinaryOperator.Gt,
      [BinaryOperator.Gt]: BinaryOperator.Le,
      [BinaryOperator.Ge]: BinaryOperator.Lt,
    };
    const op = inverse[condition.op];
    return op
      ? new BinaryExpr(
        condition.addrRange,
        op,
        condition.left,
        condition.right,
        condition.typeInfo,
      )
      : undefined;
  }

  /** Reject regions targeted by another jump, which are not single-entry. */
  private hasExternalEntry(
    stmts: AstNode[],
    bodyStartIdx: number,
    bodyEndIdx: number,
    bodyStartAddr: number,
    bodyEndAddr: number,
  ): boolean {
    for (let i = 0; i < stmts.length; i++) {
      if (i >= bodyStartIdx && i < bodyEndIdx) continue;
      if (this.containsGotoInto(stmts[i], bodyStartAddr, bodyEndAddr)) {
        return true;
      }
    }
    return false;
  }

  private containsGotoInto(
    node: AstNode,
    startAddr: number,
    endAddr: number,
  ): boolean {
    if (node.kind === AstKind.Goto) {
      const target = (node as GotoNode).target;
      return target >= startAddr && target < endAddr;
    }
    for (const [key, value] of Object.entries(node as any)) {
      if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
        continue;
      }
      if (
        Array.isArray(value) &&
        value.some((item) =>
          item && typeof item === "object" &&
          this.containsGotoInto(item as AstNode, startAddr, endAddr)
        )
      ) {
        return true;
      }
      if (
        value && typeof value === "object" && !Array.isArray(value) &&
        this.containsGotoInto(value as AstNode, startAddr, endAddr)
      ) {
        return true;
      }
    }
    return false;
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
      if (inst.opcode !== IROpcode.CJmp) continue;
      // The structured jump field is authoritative; operands[0] is the
      // TESTED REGISTER for cbz/cbnz/tbz/tbnz, not the target.
      const jump = (inst as any).jump;
      if (typeof jump === "number" && Number.isFinite(jump)) {
        return jump;
      }
      const target = (inst.operands?.[0] as any)?.value;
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
