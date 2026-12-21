// src/structurer/LoopSynthesizer.ts
// Extracted from Structurer.ts - handles loop synthesis from IR patterns

import {
  AssignExpression,
  ConstantExpression,
  type IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  collectBranchTargets,
  containsCall,
  gotoSites,
  rewriteExpressions,
  someAst,
  statementTerminates,
  walkAst,
} from "../ast/AstTraversal.ts";
import { mergeExitGuards } from "./IfElseSynthesizer.ts";
import { negateExpression } from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";
import { StackSlotNameMap } from "./StackSlot.ts";
import { sameStorage, storageOf } from "../ir/Storage.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import { implicitUnitStep } from "../arch/Instructions.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import type { LoopFact } from "../analysis/FunctionFacts.ts";

export interface LoopSynthContext {
  currentInsts: IRInstruction[];
  localVarMap: StackSlotNameMap;
  mapExprFn: (expr: IRExpression) => ExprNode;
  mapOperandFn: (op: IROperand) => ExprNode;
  mapConditionOperandFn?: (branch: IRInstruction, op: IROperand) => ExprNode;
  mapInstructionFn: (inst: IRInstruction) => AstNode | null | undefined;
}

interface StatementList {
  statements: AstNode[];
  order: number;
}

function negateLoopCondition(condition: ExprNode): ExprNode {
  return (condition instanceof BinaryExpr &&
    ConditionRecovery.invertCondition(condition)) ||
    negateExpression(condition);
}

/**
 * Synthesizes loop AST nodes from IR loop recovery information.
 */
export class LoopSynthesizer {
  private log = new Logger("LoopSynthesizer");

  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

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

    // Structure innermost loops first so an outer loop can absorb the
    // already-synthesized inner LoopNode into its body.
    const anchorAddresses = new Set<number>();
    const ordered = loops.map((loop) => {
      const anchors = [loop.condInst?.addr, loop.iterInst?.addr].filter(
        (addr): addr is number =>
          typeof addr === "number" && !Number.isNaN(addr),
      );
      for (const addr of anchors) anchorAddresses.add(addr);
      return { loop, anchors, span: this.loopSpan(loop) };
    })
      .sort((a, b) => a.span - b.span);

    let indexed: Map<number, StatementList[]> | undefined;
    const invalidateIndex = () => {
      indexed = undefined;
    };
    for (const { loop, anchors } of ordered) {
      if (!loop.blocks.size || !loop.blockRanges?.length) continue;
      const byAddress = indexed ??= this.indexStatementLists(
        stmts,
        anchorAddresses,
      );
      const candidates = new Set<StatementList>();
      for (const addr of anchors) {
        for (const list of byAddress.get(addr) ?? []) candidates.add(list);
      }
      if (candidates.size === 0) continue;
      const ranges = this.mergeBlockRanges(loop.blockRanges);
      for (const list of [...candidates].sort((a, b) => a.order - b.order)) {
        const result = this.synthesizeLoop(
          list.statements,
          loop,
          ctx,
          ranges,
          invalidateIndex,
        );
        if (!result) continue;
        if (result.loopVarName) loopVarNameGlobal = result.loopVarName;
        break;
      }
    }

    return loopVarNameGlobal;
  }

  private loopSpan(loop: LoopFact): number {
    const ranges = loop.blockRanges || [];
    if (ranges.length === 0) return 0;
    const start = Math.min(...ranges.map((r) => r.addr));
    const end = Math.max(...ranges.map((r) => r.endAddr));
    return end - start;
  }

  private mergeBlockRanges(
    ranges: LoopFact["blockRanges"],
  ): LoopFact["blockRanges"] {
    const merged: LoopFact["blockRanges"] = [];
    for (const range of [...ranges].sort((a, b) => a.addr - b.addr)) {
      if (!(range.addr < range.endAddr)) continue;
      const previous = merged.at(-1);
      if (previous && range.addr <= previous.endAddr) {
        previous.endAddr = Math.max(previous.endAddr, range.endAddr);
      } else merged.push({ ...range });
    }
    return merged;
  }

  private inBlockRanges(
    addr: number,
    ranges: LoopFact["blockRanges"],
  ): boolean {
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const { addr: start, endAddr } = ranges[middle];
      if (addr < start) high = middle;
      else if (addr >= endAddr) low = middle + 1;
      else return true;
    }
    return false;
  }

  /** Find the lists that directly contain a loop's control instructions. */
  private indexStatementLists(
    stmts: AstNode[],
    anchors: ReadonlySet<number>,
  ): Map<number, StatementList[]> {
    const byAddress = new Map<number, StatementList[]>();
    let order = 0;
    const visit = (statements: AstNode[]) => {
      const list = { statements, order: order++ };
      for (const statement of statements) {
        const addr = statement.addrRange[0];
        if (anchors.has(addr)) {
          const owners = byAddress.get(addr);
          if (!owners) byAddress.set(addr, [list]);
          else owners.push(list);
        }
        for (const child of childStatementLists(statement)) visit(child);
      }
    };
    visit(stmts);
    return byAddress;
  }

  private synthesizeLoop(
    stmts: AstNode[],
    loop: LoopFact,
    ctx: LoopSynthContext,
    ranges: LoopFact["blockRanges"],
    invalidateIndex: () => void,
  ): { loopVarName?: string } | undefined {
    try {
      const region = this.findLoopStatementRegion(
        stmts,
        loop,
        ranges,
      );
      if (!region) return undefined;
      const { firstIdx, lastIdx, indices } = region;
      if (
        loop.source.headerHasEffects && !indices.some((index) => {
          const [start, end] = stmts[index].addrRange;
          return start >= loop.header && end <= loop.condInst.addr;
        })
      ) return undefined;
      // The region must anchor on this loop's own control instructions;
      // otherwise the loop lives in some nested statement list.
      const anchors = new Set(
        [loop.condInst?.addr, loop.iterInst?.addr]
          .filter((a): a is number => typeof a === "number"),
      );
      if (
        anchors.size > 0 &&
        !indices.some((idx) => anchors.has(stmts[idx]?.addrRange?.[0]))
      ) {
        return undefined;
      }
      // Already-structured loops inside the region are fine when they are
      // strictly nested inner loops; anything else means this region was
      // already consumed.
      if (
        indices.some((idx) => {
          const s = stmts[idx];
          return s?.kind === AstKind.Loop &&
            !this.isNestedLoopNode(s as LoopNode, loop);
        })
      ) {
        this.log.debug("Skipping counted loop over existing loop");
        return undefined;
      }
      if (this.rangeContainsSwitch(stmts, firstIdx, lastIdx)) {
        this.log.debug("Skipping counted loop synthesis over recovered switch");
        return undefined;
      }

      // Build loop components
      const initNode = this.buildInitNode(stmts, loop, ctx);
      let condNode = this.branchStayCondition(
        loop.condInst,
        loop.conditionInverted === true,
        ctx,
      );
      let iterNode = this.buildIterNode(stmts, loop, ctx);
      // A latch- or header-tested loop with no recovered counter is a faithful
      // do/while or while: the test position (bottom vs top) picks which.
      // Counted loops (init AND iter present) keep their for/do-while decision
      // below and are unaffected.
      const bareTested = (loop.source?.latchTested === true ||
        loop.source?.headerTested === true ||
        loop.source?.headerHasEffects === true) &&
        !!condNode &&
        !initNode && !iterNode;
      const shortcutBackedgeCycle =
        loop.source?.absorbedShortcutBackedge === true &&
        !loop.source.headerTested && !!condNode &&
        !initNode && !iterNode;
      if (
        !condNode ||
        (!bareTested && !shortcutBackedgeCycle && (!initNode || !iterNode))
      ) {
        this.log.debug(
          `Skipping loop synthesis @0x${
            loop.header.toString(16)
          }: fact mapping failed`,
        );
        return undefined;
      }

      // Combining an earlier exit with a post-test would skip that exit on
      // the first iteration. Decide the test position from the latch alone.
      const doWhile = loop.source.latchTested === true &&
        !this.preTestHoldsOnEntry(initNode, condNode);
      const tests = new Map<number, IRInstruction>();
      if (!shortcutBackedgeCycle) tests.set(loop.condInst.addr, loop.condInst);
      if (!doWhile && !shortcutBackedgeCycle) {
        for (const { inst, inverted } of loop.source.extraCondInsts ?? []) {
          const clause = this.branchStayCondition(inst, inverted, ctx);
          if (!clause) return;
          condNode = new BinaryExpr(
            condNode.addrRange,
            BinaryOperator.LogAnd,
            condNode,
            clause,
          );
          tests.set(inst.addr, inst);
        }
      }

      const bodyStmts = this.buildLoopBody(
        stmts,
        indices,
        loop,
        ctx,
        tests,
      );
      if (bareTested && !loop.source.latchTested) {
        if (!this.rotatePreTestBody(bodyStmts, loop, ctx)) return undefined;
      }
      this.removeCallsEmbeddedInCondition(bodyStmts, condNode);
      // Jumps to the header restart the loop; in a rotated loop the
      // continue edge instead targets the latch block that holds the
      // increment, so both count.
      const continueTargets = new Set([loop.header]);
      // A post-test loop keeps the increment at the end of its body, where
      // `continue` would skip it.
      if (iterNode && !doWhile) continueTargets.add(loop.tail);
      this.normalizeLoopContinues(bodyStmts, continueTargets);
      if (bodyStmts.at(-1)?.kind === AstKind.Continue) {
        bodyStmts.pop();
      }

      // The latch block may hold MORE updates than the chosen iterator
      // (e.g. a counter increment followed by bound reloads and copies). They
      // must live in the for-iter clause, in address order: body placement
      // executes them too early and may be skipped by continue.
      const latchExtras = iterNode
        ? this.extractLatchIterStatements(bodyStmts, loop)
        : [];
      if (iterNode && latchExtras.length > 0) {
        const seq = [...latchExtras, iterNode].sort(
          (a, b) => (a.addrRange?.[0] ?? 0) - (b.addrRange?.[0] ?? 0),
        );
        iterNode = new BlockNode(iterNode.addrRange, seq);
      }

      // In a rotated loop the latch has a lower address than the header,
      // so span the block ranges instead of [header, tail].
      const addrRange: [number, number] = [
        Math.min(...loop.blockRanges.map((r) => r.addr)),
        Math.max(...loop.blockRanges.map((r) => r.endAddr)),
      ];

      const bareWhile = bareTested && !doWhile &&
        (loop.source?.headerTested === true ||
          loop.source?.headerHasEffects === true);

      let lnode: LoopNode;
      if (shortcutBackedgeCycle) {
        // Both the conditional shortcut and the final latch return to the
        // same value-producing header. Keep the real exit branch in the body
        // and express the cycle itself as an unconditional source loop.
        const bodyNode = new BlockNode(addrRange, bodyStmts);
        lnode = new LoopNode(
          addrRange,
          LoopType.While,
          undefined,
          new ConstExpr(addrRange, 1),
          undefined,
          bodyNode,
        );
      } else if (bareWhile) {
        // A pre-test while: the condition is evaluated before the body; any
        // reload stayed in the body, so there is no separate init/iter.
        let whileCond: AstNode = condNode;
        let whileBody = bodyStmts;
        if (
          loop.source?.headerFeedsCondition || loop.source?.headerHasEffects
        ) {
          // The header's temporaries belong to the condition. Fold them in
          // (`while (it.hasNext())`); when that is not possible, keep them
          // ahead of an explicit exit test inside a `while (true)`.
          const headerStmts = this.headerStatements(bodyStmts, loop);
          const folded = loop.source?.headerHasEffects
            ? undefined
            : this.foldHeaderIntoCondition(headerStmts, condNode);
          const rest = bodyStmts.filter((stmt) => !headerStmts.includes(stmt));
          if (folded) {
            whileCond = folded;
            whileBody = rest;
          } else {
            const exit = new IfNode(
              condNode.addrRange,
              negateLoopCondition(condNode as ExprNode),
              new BlockNode(condNode.addrRange, [
                new BreakNode(condNode.addrRange),
              ]),
            );
            whileCond = new ConstExpr(addrRange, 1);
            whileBody = [...headerStmts, exit, ...rest];
          }
        }
        const bodyNode = new BlockNode(addrRange, whileBody);
        lnode = new LoopNode(
          addrRange,
          LoopType.While,
          undefined,
          whileCond,
          undefined,
          bodyNode,
        );
      } else if (doWhile) {
        // A sequence iter goes back into the body as plain statements; a bare
        // pointer/edge walk has no recovered iterator at all.
        if (iterNode instanceof BlockNode) {
          bodyStmts.push(...iterNode.statements);
        } else if (iterNode) {
          bodyStmts.push(iterNode);
        }
        const bodyNode = new BlockNode(addrRange, bodyStmts);
        lnode = new LoopNode(
          addrRange,
          LoopType.DoWhile,
          undefined,
          condNode,
          undefined,
          bodyNode,
        );
      } else {
        const bodyNode = new BlockNode(addrRange, bodyStmts);
        lnode = new LoopNode(
          addrRange,
          LoopType.For,
          initNode,
          condNode,
          iterNode,
          bodyNode,
        );
      }

      // Replace statements with loop node. Statements interleaved in the
      // region that are not part of the loop (e.g. preheader setup between
      // the hoisted init instruction and the loop header) must stay in front
      // of the loop so their definitions keep dominating their uses.
      const indexSet = new Set(indices);
      let insertAt = firstIdx;
      for (let si = firstIdx; si <= lastIdx; si++) {
        if (indexSet.has(si)) continue;
        const start = stmts[si]?.addrRange?.[0];
        if (typeof start === "number" && start < loop.header) insertAt++;
      }
      invalidateIndex();
      for (let i = indices.length - 1; i >= 0; i--) {
        stmts.splice(indices[i], 1);
      }
      // A post-test loop and a loop gated by a preheader guard keep their
      // initializer at its original position. Setup statements between the
      // initializer and guard may depend on it, so place the loop after those
      // preserved statements instead of moving the initializer beside it.
      if ((doWhile || loop.source?.entryGuarded === true) && initNode) {
        if (loop.source?.entryGuarded === true) lnode.init = undefined;
        stmts.splice(firstIdx, 0, initNode);
        stmts.splice(insertAt + 1, 0, lnode);
      } else {
        stmts.splice(insertAt, 0, lnode);
      }

      const loopPos = stmts.indexOf(lnode);
      const normalExit = this.loopNormalExit(loop, addrRange);
      if (normalExit !== undefined) {
        this.normalizeLoopBreaks(stmts, lnode, loopPos, addrRange, normalExit);
      }
      // When the condition-exit target is not the statement laid out
      // after the loop, falling through would run another branch's code:
      // make the exit explicit.
      const afterLoop = stmts[loopPos + 1];
      if (
        normalExit !== undefined &&
        afterLoop?.addrRange?.[0] !== normalExit &&
        stmts.some((s) => s.addrRange?.[0] === normalExit)
      ) {
        // Address just inside the loop span: region-based structuring
        // (forward-skip inversion) must keep this exit jump WITH the
        // loop, not treat it as the join point after it.
        stmts.splice(
          loopPos + 1,
          0,
          new GotoNode([addrRange[1] - 1, addrRange[1] - 1], normalExit),
        );
      }
      // A rotated loop is entered by jumping to its header (the condition
      // block); a structured pre-test loop already starts there, so a goto
      // directly in front of the loop node is redundant.
      const before = stmts[loopPos - 1];
      if (
        before?.kind === AstKind.Goto &&
        (before as GotoNode).target === loop.header
      ) {
        stmts.splice(loopPos - 1, 1);
      }

      return {};
    } catch (e) {
      this.log.debug("Loop synthesis failed: " + e);
      return undefined;
    }
  }

  /** True when the already-synthesized loop node is an inner loop of ours. */
  private isNestedLoopNode(node: LoopNode, loop: LoopFact): boolean {
    const header = node.addrRange?.[0];
    return typeof header === "number" && header !== loop.header &&
      loop.blocks.has(header);
  }

  private findLoopStatementRegion(
    stmts: AstNode[],
    loop: LoopFact,
    ranges: LoopFact["blockRanges"],
  ): { firstIdx: number; lastIdx: number; indices: number[] } | undefined {
    const controlAddrs = new Set(
      [loop.initInst?.addr, loop.condInst?.addr, loop.iterInst?.addr]
        .filter((addr): addr is number => typeof addr === "number"),
    );

    const idx: number[] = [];
    for (let si = 0; si < stmts.length; si++) {
      const start = stmts[si]?.addrRange?.[0];
      if (
        typeof start === "number" && !Number.isNaN(start) &&
        (controlAddrs.has(start) || this.inBlockRanges(start, ranges))
      ) {
        idx.push(si);
      }
    }
    if (idx.length === 0) return undefined;

    return { firstIdx: idx[0], lastIdx: idx[idx.length - 1], indices: idx };
  }

  private buildInitNode(
    stmts: AstNode[],
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.initInst) return undefined;
    const idx = stmts.findIndex(
      (s) => s && s.addrRange && s.addrRange[0] === loop.initInst!.addr,
    );
    const fromFact = this.buildInitNodeFromFact(loop, ctx);
    if (fromFact) return fromFact;
    if (idx >= 0) return stmts[idx];
    return ctx.mapInstructionFn(loop.initInst) ?? undefined;
  }

  private buildInitNodeFromFact(
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.initInst) return undefined;
    const target = this.counterVariable(loop, ctx);
    if (!target) return undefined;
    // A computing init like `bic w21, w8, w8, asr 31` (max(w8, 0)) must
    // map its full expression; operand[1] alone would flatten it to w8.
    // Plain register/constant inits keep the operand path.
    const src = loop.initInst.expr instanceof AssignExpression
      ? loop.initInst.expr.src
      : undefined;
    const complexSrc = src !== undefined &&
      !(src instanceof RegisterExpression) &&
      !(src instanceof ConstantExpression);
    const value = loop.initInst.operands?.[1];
    // A zero idiom (`xor r14d, r14d`) lifts to a constant while its operand
    // is the register itself; the lifted value is the init.
    const idiom = src instanceof ConstantExpression &&
      value instanceof IRRegister;
    const mapped = complexSrc || idiom
      ? ctx.mapExprFn(src)
      : (value !== undefined ? ctx.mapOperandFn(value) : undefined);
    if (mapped === undefined) return undefined;
    return new AssignmentNode(
      [loop.initInst.addr, loop.initInst.endAddr],
      target,
      mapped,
    );
  }

  /** Body statements that came from the header block ahead of its test. */
  private headerStatements(bodyStmts: AstNode[], loop: LoopFact): AstNode[] {
    const headerRange = (loop.blockRanges || []).find((range) =>
      range.addr === loop.header
    );
    if (!headerRange) return [];
    const condAddr = loop.condInst.addr;
    return bodyStmts.filter((stmt) => {
      const [start, end] = stmt.addrRange;
      return start >= headerRange.addr && end <= condAddr;
    });
  }

  /**
   * Substitute header temporaries into the loop condition. Every header
   * statement must be a register assignment consumed exactly once by the
   * condition (or by a later header statement); a call result may not be
   * duplicated. Returns the rewritten condition or undefined when the fold
   * would change evaluation.
   */
  private foldHeaderIntoCondition(
    headerStmts: AstNode[],
    condNode: AstNode,
  ): AstNode | undefined {
    if (headerStmts.length === 0) return undefined;
    const values = new Map<string, ExprNode>();
    const uses = new Map<string, number>();
    const substitute = (node: AstNode): AstNode =>
      rewriteExpressions(node, (expression) => {
        if (!(expression instanceof VarRefExpr)) return expression;
        const replacement = values.get(expression.name);
        if (replacement === undefined) return expression;
        uses.set(expression.name, (uses.get(expression.name) ?? 0) + 1);
        return replacement;
      });
    for (const stmt of headerStmts) {
      if (stmt.kind !== AstKind.Assignment) return undefined;
      const assignment = stmt as AssignmentNode;
      if (!(assignment.target instanceof VarRefExpr)) return undefined;
      const value = substitute(assignment.value) as ExprNode;
      values.set(assignment.target.name, value);
      uses.set(assignment.target.name, 0);
    }
    const condition = substitute(condNode);
    for (const [name, count] of uses) {
      if (count === 0) return undefined;
      if (count > 1 && containsCall(values.get(name))) return undefined;
    }
    return condition;
  }

  private branchStayCondition(
    branch: IRInstruction,
    inverted: boolean,
    ctx: LoopSynthContext,
  ): ExprNode | undefined {
    let condition = branch.expandedCondition?.predicate;
    if (!condition) {
      const idx = ctx.currentInsts.indexOf(branch);
      if (idx >= 0) {
        const recovery = new ConditionRecovery(
          ctx.currentInsts,
          (op) =>
            ctx.mapConditionOperandFn?.(branch, op) ?? ctx.mapOperandFn(op),
          this.arch,
        );
        condition = recovery.branchFactAt(idx)?.condition;
      }
    }
    if (!condition && branch.expr instanceof AssignExpression) {
      try {
        condition = ctx.mapExprFn(branch.expr.src);
      } catch {
        // A bytecode lifter may still supply a predicate through its IfNode.
      }
    }
    if (!condition) {
      const mapped = ctx.mapInstructionFn(branch);
      const predicate = mapped instanceof IfNode ? mapped.condition : mapped;
      if (!(predicate instanceof ExprNode)) return;
      condition = predicate;
    }
    return inverted ? negateLoopCondition(condition) : condition;
  }

  private buildIterNode(
    stmts: AstNode[],
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.iterInst) return undefined;
    const fromFact = this.buildIterNodeFromFact(loop, ctx);
    if (fromFact) return fromFact;

    const idx = stmts.findIndex(
      (s) => s && s.addrRange && s.addrRange[0] === loop.iterInst!.addr,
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
    if (!loop.iterInst) return undefined;
    const target = this.counterVariable(loop, ctx);
    if (!target) return undefined;

    const inst = loop.iterInst;
    const range: [number, number] = [inst.addr, inst.endAddr];
    const assign = inst.expr instanceof AssignExpression
      ? inst.expr
      : undefined;
    const step = constantAdjustment(assign?.src);
    const dst = assign && storageOf(assign.dst);
    const read = step && storageOf(step.base);
    // Name an indirect self-update through its recovered slot. A different
    // input register or a compound source needs the full lifted expression.
    if (assign && !(read && dst && sameStorage(read, dst, this.arch))) {
      return new AssignmentNode(range, target, ctx.mapExprFn(assign.src));
    }
    const op = step?.op ?? implicitUnitStep(inst);
    if (!op) return;
    return new AssignmentNode(
      range,
      target,
      new BinaryExpr(
        range,
        op,
        target,
        new ConstExpr(range, step?.amount ?? 1),
      ),
    );
  }

  /**
   * True when the loop condition can be proven true for the initial value
   * of the induction variable (e.g. init `i = 0`, condition `i != 3`), in
   * which case a pre-test rendering is equivalent to the post-test loop.
   */
  private preTestHoldsOnEntry(
    initNode: AstNode | undefined,
    condNode: AstNode,
  ): boolean {
    if (
      !initNode || initNode.kind !== AstKind.Assignment ||
      !(condNode instanceof BinaryExpr)
    ) {
      return false;
    }
    const init = initNode as AssignmentNode;
    if (
      !(init.target instanceof VarRefExpr) ||
      !(init.value instanceof ConstExpr) ||
      typeof init.value.value !== "number"
    ) {
      return false;
    }
    const name = init.target.name;
    const initVal = init.value.value;

    const sideValue = (side: AstNode): number | undefined => {
      if (side instanceof ConstExpr && typeof side.value === "number") {
        return side.value;
      }
      if (side instanceof VarRefExpr && this.sameVarName(side.name, name)) {
        return initVal;
      }
      return undefined;
    };
    const left = sideValue(condNode.left);
    const right = sideValue(condNode.right);
    if (left === undefined || right === undefined) return false;

    switch (condNode.op) {
      case BinaryOperator.Ne:
        return left !== right;
      case BinaryOperator.Eq:
        return left === right;
      case BinaryOperator.Lt:
        return left < right;
      case BinaryOperator.Le:
        return left <= right;
      case BinaryOperator.Gt:
        return left > right;
      case BinaryOperator.Ge:
        return left >= right;
      default:
        return false;
    }
  }

  private sameVarName(a: string, b: string): boolean {
    if (a === b) return true;
    return this.arch.sameRegister(a, b);
  }

  private counterVariable(
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): VarRefExpr | undefined {
    const counter = loop.source?.counter;
    const name = counter instanceof IRRegister
      ? counter.name
      : counter instanceof IRMemoryRef
      ? ctx.localVarMap.getMemoryRef(counter)
      : undefined;
    return name ? new VarRefExpr([0, 0], name) : undefined;
  }

  private buildLoopBody(
    stmts: AstNode[],
    indices: number[],
    loop: LoopFact,
    ctx: LoopSynthContext,
    tests: ReadonlyMap<number, IRInstruction>,
  ): AstNode[] {
    const bodyStmts: AstNode[] = [];
    // A block laid out between two loop members can be an early exit.
    // Once we extract the body its fallthrough must be explicit, or the
    // side path is no longer reachable and tail pruning deletes it.
    const sideExits = new Map<number, IRInstruction>();
    for (const inst of ctx.currentInsts) {
      if (
        inst.opcode === IROpcode.CJmp && inst.jump !== undefined &&
        inst.fail !== undefined &&
        loop.blocks.has(inst.jump) && !loop.blocks.has(inst.fail)
      ) sideExits.set(inst.addr, inst);
    }

    const producers = new Set<number>();
    for (const inst of tests.values()) {
      if (inst.expandedCondition) {
        producers.add(inst.expandedCondition.producer);
      }
    }
    for (const [position, si] of indices.entries()) {
      const s = stmts[si];
      const sa = s.addrRange[0];

      // Skip loop control instructions
      if (loop.initInst && sa === loop.initInst.addr) continue;
      // Preparation may end at the transfer's start, even at the same address.
      const test = tests.get(sa);
      if (test && s.addrRange[1] === test.endAddr) {
        // Multi-effect latches perform body work before their conditional transfer.
        if (
          !test.hardwareLoopLatch || s.kind === AstKind.If ||
          s.kind === AstKind.Goto
        ) continue;
      }
      if (loop.iterInst && sa === loop.iterInst.addr) continue;
      if (producers.has(sa)) continue;

      const branch = sideExits.get(sa);
      const next = indices[position + 1];
      if (
        branch?.fail !== undefined && s instanceof IfNode && !s.elseBlock &&
        s.thenBlock.statements.length === 1 &&
        s.thenBlock.statements[0] instanceof GotoNode &&
        s.thenBlock.statements[0].target === branch.jump &&
        stmts[si + 1]?.addrRange[0] === branch.fail &&
        next !== undefined && next > si + 1
      ) {
        const exit = new GotoNode(s.addrRange, branch.fail);
        if (stmts[next]?.addrRange[0] === branch.jump) {
          bodyStmts.push(
            new IfNode(
              s.addrRange,
              negateLoopCondition(s.condition as ExprNode),
              new BlockNode(s.addrRange, [exit]),
            ),
          );
        } else bodyStmts.push(s, exit);
      } else bodyStmts.push(s);
    }

    return bodyStmts;
  }

  /** Start a rotated pre-test body after its header, preserving its old exit. */
  private rotatePreTestBody(
    body: AstNode[],
    loop: LoopFact,
    ctx: LoopSynthContext,
  ): boolean {
    const split = body.findIndex((stmt) => stmt.addrRange[0] >= loop.header);
    if (split <= 0) return true;
    const continuation = body.slice(0, split);
    // The physically last block can fall out of the loop on an error path.
    // Moving the earlier continuation behind it must not turn that edge into
    // fallthrough to the continuation. Keep the original successor explicit.
    const ranges = loop.blockRanges ?? [];
    const last =
      ctx.currentInsts.filter((inst) =>
        ranges.some((range) =>
          inst.addr >= range.addr && inst.addr < range.endAddr
        )
      ).sort((a, b) => b.addr - a.addr)[0];
    // A condition at the physical end is already moved ahead of the body by
    // while-condition recovery (including any value-producing header work).
    if (last?.addr === loop.condInst.addr) return true;
    const address = continuation[0].addrRange[0];
    const branch = body.at(-1);
    const taken = branch instanceof IfNode ? branch.thenBlock.statements : [];
    if (
      last?.opcode !== IROpcode.CJmp || last.fail === undefined ||
      !(branch instanceof IfNode) || branch.elseBlock || taken.length !== 1 ||
      branch.addrRange[0] !== last.addr ||
      !(taken[0] instanceof GotoNode) || taken[0].target !== address ||
      someAst(body, (node) =>
        node instanceof GotoNode && node !== taken[0] &&
        node.target >= address && node.target < loop.header)
    ) return false;
    // The taken edge enters the continuation; its opposite leaves the loop.
    // Inverting this skip keeps the exit conditional after rotating the body.
    const exit = new IfNode(
      branch.addrRange,
      negateLoopCondition(branch.condition as ExprNode),
      new BlockNode(branch.addrRange, [
        new GotoNode(branch.addrRange, last.fail),
      ]),
    );
    body.splice(
      0,
      body.length,
      ...body.slice(split, -1),
      exit,
      ...continuation,
    );
    return true;
  }

  /**
   * Turn body gotos that leave the loop into structured exits.
   *
   * A goto straight to the loop's normal continuation is a `break`. A goto
   * to a single-entry region that sits directly after the loop and rejoins
   * the normal continuation (the compiler hoisted a `{...; break;}` tail
   * out of the body) sinks that region back into the body, so the normal
   * exit no longer falls through code it must skip.
   */
  private normalizeLoopBreaks(
    stmts: AstNode[],
    lnode: LoopNode,
    loopPos: number,
    loopRange: [number, number],
    normalExit: number,
  ): void {
    // Replace from the end so list indices survive splices.
    for (const site of gotoSites(lnode.body.statements, "break").reverse()) {
      const { target, addrRange: range } = site.jump;
      if (target >= loopRange[0] && target < loopRange[1]) continue;
      if (target === normalExit) {
        site.list[site.idx] = new BreakNode(range);
        continue;
      }
      // Sink candidate: the region [target, normalExit) laid out directly
      // after the loop, jumped to only from this goto.
      const first = stmts[loopPos + 1];
      if (!first || first.addrRange?.[0] !== target) continue;
      let end = loopPos + 1;
      while (
        end < stmts.length &&
        typeof stmts[end].addrRange?.[0] === "number" &&
        stmts[end].addrRange[0] >= target &&
        stmts[end].addrRange[0] < normalExit
      ) {
        end++;
      }
      if (
        end === loopPos + 1 ||
        [...collectBranchTargets(stmts, site.jump)].some((addr) =>
          addr >= target && addr < normalExit
        )
      ) continue;
      const region = stmts.splice(loopPos + 1, end - (loopPos + 1));
      const terminal = region.at(-1)?.kind;
      site.list.splice(
        site.idx,
        1,
        ...region,
        ...(terminal === AstKind.Return || terminal === AstKind.Throw
          ? []
          : [new BreakNode(range)]),
      );
    }
  }

  /** Address execution continues at after the loop condition fails. */
  private loopNormalExit(
    loop: LoopFact,
    loopRange: [number, number],
  ): number | undefined {
    const cond = loop.condInst;
    for (const target of [cond.jump, cond.fail]) {
      if (
        typeof target === "number" &&
        (target < loopRange[0] || target >= loopRange[1])
      ) {
        return target;
      }
    }
    return undefined;
  }

  /**
   * Simple register assignments living in the latch block (between the
   * latch start and its branch) are per-iteration updates: move them out
   * of the body so they join the for-iter sequence. This includes bound
   * reloads and copies, not only self-updates.
   */
  private extractLatchIterStatements(
    bodyStmts: AstNode[],
    loop: LoopFact,
  ): AstNode[] {
    const iterAddr = loop.iterInst?.addr;
    if (typeof iterAddr !== "number") return [];
    const latchRange = (loop.blockRanges || []).find(
      (r) => r.addr === loop.tail,
    );
    if (!latchRange) return [];
    const out: AstNode[] = [];
    for (let i = bodyStmts.length - 1; i >= 0; i--) {
      const stmt = bodyStmts[i];
      const addr = stmt.addrRange?.[0];
      if (
        stmt.kind === AstKind.Assignment &&
        typeof addr === "number" &&
        addr > iterAddr && addr < latchRange.endAddr &&
        this.isRegisterIterationAssignment(stmt as AssignmentNode)
      ) {
        out.unshift(stmt);
        bodyStmts.splice(i, 1);
      }
    }
    return out;
  }

  private isRegisterIterationAssignment(stmt: AssignmentNode): boolean {
    const target = stmt.target;
    return target instanceof VarRefExpr &&
      this.arch.isRegister(target.name) &&
      !this.arch.isFlagRegister(target.name);
  }

  /**
   * `reg = f(reg, ...)` on a non-flag register: a genuine per-iteration
   * update. Spills, argument setup and flag recomputations stay in the
   * body for the later cleanup passes.
   */
  private isRegisterSelfUpdate(stmt: AssignmentNode): boolean {
    const target = stmt.target;
    if (!(target instanceof VarRefExpr)) return false;
    const name = target.name;
    if (!this.arch.isRegister(name) || this.arch.isFlagRegister(name)) {
      return false;
    }
    const aliases = this.arch.aliasesOf(name);
    return someAst(
      stmt.value,
      (node) => node instanceof VarRefExpr && aliases.has(node.name),
    );
  }

  /**
   * `if (c) continue; STMT;` at the end of a loop body reads better as
   * `if (!c) { STMT; }`. Only applied when exactly one statement is
   * skipped; longer tails keep the continue form. Runs late (from the
   * Structurer) because call statements materialize after loop synthesis.
   */
  invertSingleStatementSkips(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind === AstKind.If) {
        const ifNode = stmt as IfNode;
        const then = ifNode.thenBlock?.statements;
        if (
          !ifNode.elseBlock &&
          then?.length === 1 &&
          then[0].kind === AstKind.Continue &&
          i === stmts.length - 2 &&
          ifNode.condition instanceof BinaryExpr
        ) {
          const inverted = ConditionRecovery.invertCondition(ifNode.condition);
          if (inverted) {
            const rest = stmts.splice(i + 1, 1);
            stmts[i] = new IfNode(
              ifNode.addrRange,
              inverted,
              new BlockNode(rest[0].addrRange, rest),
            );
          }
        }
        continue;
      }
      for (const child of childStatementLists(stmt)) {
        this.invertSingleStatementSkips(child);
      }
    }
  }

  /** Reattach shared switch tails laid out after an infinite dispatch
   * loop. No switch path may fall through into the moved region. */
  recoverDispatchTails(stmts: AstNode[]): void {
    for (let i = 1; i + 1 < stmts.length; i++) {
      const header = stmts[i - 1], loop = stmts[i];
      if (
        !(header instanceof LabelNode && loop instanceof LoopNode) ||
        loop.loopType !== LoopType.While || loop.init || loop.iter ||
        !(loop.condition instanceof ConstExpr) || loop.condition.value !== 1 ||
        !(stmts[i + 1] instanceof LabelNode)
      ) continue;
      const body = loop.body.statements;
      const dispatch = body.at(-1);
      if (
        !(dispatch instanceof SwitchNode) || !dispatch.cases.some((c) =>
          c.label === "default" && !c.whereCondition
        ) ||
        body.some((node) =>
          node.kind === AstKind.VariableDecl
        ) ||
        !collectBranchTargets([dispatch]).has(stmts[i + 1].addrRange[0]) ||
        // A break before the dispatch also falls through to the old tail.
        someAst(body, (node) => node instanceof BreakNode) ||
        !statementTerminates(dispatch.cases.at(-1)?.body) &&
          dispatch.cases.at(-1)?.body.statements.at(-1)?.kind !==
            AstKind.Continue
      ) continue;
      let end = i;
      for (let j = i + 1; j < stmts.length; j++) {
        const stmt = stmts[j];
        if (
          someAst(stmt, (n) =>
            n instanceof BreakNode || n instanceof ContinueNode ||
            n instanceof LoopNode || n instanceof SwitchNode ||
            n.kind === AstKind.Try ||
            n.kind === AstKind.VariableDecl || n.kind === AstKind.Return ||
            n.kind === AstKind.Throw)
        ) {
          break;
        }
        if (
          stmt instanceof GotoNode && stmt.label === header.name &&
          stmt.target === header.addrRange[0]
        ) {
          end = j;
        }
      }
      if (end === i) {
        continue;
      }
      const tail = stmts.slice(i + 1, end + 1);
      const outside = collectBranchTargets([
        ...stmts.slice(0, i),
        ...stmts.slice(end + 1),
      ]);
      if (
        someAst(
          tail,
          (n) =>
            n instanceof LabelNode && outside.has(n.addrRange[0]),
        )
      ) {
        continue;
      }
      this.normalizeLoopContinues(tail, new Set([header.addrRange[0]]));
      this.moveCaseTails(dispatch, body, tail);
      if (tail.at(-1) instanceof ContinueNode) {
        tail.pop();
      }
      body.push(...tail);
      stmts.splice(i + 1, end - i);
    }
  }

  /** A closed dispatch cannot fall through. Move a detached tail
   * to its sole case jump without copying it or moving shared entries. */
  private moveCaseTails(
    dispatch: SwitchNode,
    body: AstNode[],
    tail: AstNode[],
  ): void {
    if (
      someAst(
        dispatch,
        (n) => n.kind === AstKind.Try || n.kind === AstKind.VariableDecl,
      )
    ) return;
    const terminal = (n: AstNode) =>
      n instanceof GotoNode || n instanceof ContinueNode;
    const sites = gotoSites([dispatch], "continue");
    while (sites.length) {
      const { jump, list, idx } = sites.pop()!;
      const start = tail.findIndex((n) =>
        n instanceof LabelNode && n.name === jump.label &&
        n.addrRange[0] === jump.target
      );
      if (start < 0 || start > 0 && !terminal(tail[start - 1])) continue;
      let end = start + 1;
      while (end < tail.length && !terminal(tail[end])) end++;
      if (end === tail.length) continue;
      // The first label disappears. Interior labels move with the region,
      // so every edge to them must originate inside it.
      if (collectBranchTargets([...body, ...tail], jump).has(jump.target)) {
        continue;
      }
      const outside = collectBranchTargets([
        ...body,
        ...tail.slice(0, start),
        ...tail.slice(end + 1),
      ], jump);
      if (
        someAst(
          tail.slice(start + 1, end),
          (n) => n instanceof LabelNode && outside.has(n.addrRange[0]),
        )
      ) continue;
      const moved = tail.splice(start, end - start + 1).slice(1);
      // Only the removed jump could enter the moved guard. The first
      // guard's jump is still pending and may now own the shared exit.
      if (mergeExitGuards(list[idx - 1], moved[0])) moved.shift();
      list.splice(idx, 1, ...moved);
      // The moved body may itself jump to another detached case.
      for (const site of gotoSites(moved)) {
        sites.push(
          site.list === moved
            ? { list, idx: idx + site.idx, jump: site.jump }
            : site,
        );
      }
    }
    this.joinDispatchCases(dispatch);
  }

  /** Reorder whole fallthrough groups only. A case label still enters
   * its original body, including when another jump uses the same label. */
  private joinDispatchCases({ cases }: SwitchNode): void {
    if (
      cases.some((c) =>
        c.whereCondition || c.swiftPattern || c.swiftString !== undefined ||
        typeof c.label !== "number" && c.label !== "default"
      ) ||
      new Set(cases.map((c) => c.label)).size !== cases.length
    ) return;
    const pending = new Set<typeof cases>();
    const entries = new Map<number, typeof cases>();
    let start = 0;
    for (const [i, arm] of cases.entries()) {
      const last = arm.body.statements.at(-1);
      if (!(last instanceof GotoNode || last instanceof ContinueNode)) continue;
      const group = cases.slice(start, i + 1);
      pending.add(group);
      const entry = group[0].body.statements[0];
      if (entry instanceof LabelNode) entries.set(entry.addrRange[0], group);
      start = i + 1;
    }
    if (start !== cases.length || !entries.size) return;
    const next = new Map<typeof cases, typeof cases>();
    const heads = new Set(pending);
    for (const group of pending) {
      const jump = group.at(-1)!.body.statements.at(-1);
      if (!(jump instanceof GotoNode)) continue;
      const dest = entries.get(jump.target);
      const entry = dest?.[0].body.statements[0];
      if (
        dest && dest !== group && entry instanceof LabelNode &&
        entry.name === jump.label
      ) {
        next.set(group, dest);
        heads.delete(dest);
      }
    }
    if (!next.size) return;
    // Emit chains first. A cycle retains its edge back to the first
    // emitted group, as does any additional incoming jump.
    cases.length = 0;
    for (const head of [...heads, ...pending]) {
      let group = head;
      while (pending.delete(group)) {
        for (const arm of group) cases.push(arm);
        const dest = next.get(group);
        if (!dest || !pending.has(dest)) break;
        group.at(-1)!.body.statements.pop();
        group = dest;
      }
    }
  }

  private normalizeLoopContinues(
    stmts: AstNode[],
    continueTargets: Set<number>,
  ): void {
    for (const { list, idx, jump } of gotoSites(stmts, "continue")) {
      if (continueTargets.has(jump.target)) {
        list[idx] = new ContinueNode(jump.addrRange);
      }
    }
  }

  private removeCallsEmbeddedInCondition(
    stmts: AstNode[],
    condition: AstNode,
  ): void {
    const callAddrs = new Set<number>();
    walkAst(condition, (node) => {
      if (
        node.kind === AstKind.Call && typeof node.addrRange?.[0] === "number"
      ) {
        callAddrs.add(node.addrRange[0]);
      }
    });
    if (callAddrs.size === 0) return;

    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      if (
        stmt instanceof ExprStmtNode && stmt.expr?.kind === AstKind.Call &&
        callAddrs.has(stmt.expr.addrRange?.[0])
      ) {
        stmts.splice(i, 1);
      }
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
    for (const child of childStatementLists(node)) {
      if (child.some((stmt) => this.nodeContainsKind(stmt, kind))) return true;
    }
    return false;
  }
}
