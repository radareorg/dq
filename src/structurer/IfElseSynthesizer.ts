// src/structurer/IfElseSynthesizer.ts
// Extracted from Structurer.ts - handles if/else synthesis from IR patterns

import {
  IRBasicBlock,
  IRFunction,
  IRInstruction,
  IROpcode,
  type IROperand,
} from "../ir/IR.ts";
import {
  AddrRange,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  cloneAst,
  ConditionalExpr,
  ContinueNode,
  ExprNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  LoopNode,
  LoopType,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  collectBranchTargets,
  containsObservableEffect,
  dropRedundantGuard,
  forEachBranchTarget,
  gotoSites,
  someAst,
} from "../ast/AstTraversal.ts";
import { directBranch } from "../analysis/DirectBranch.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { invertCondition } from "../ast/Condition.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import { Logger } from "../utils/Logger.ts";

interface Landing {
  list: AstNode[];
  index: number;
}

interface IndexedLanding {
  deepest: Landing & { statement: AstNode };
  depth: number;
  ambiguous: boolean;
  statements: AstNode[];
}

// A jump into a skipped region can originate outside its enclosing
// statement list. Index only on the first candidate in this pass.
function entryCheck(root: AstNode[]) {
  let targets: number[] | undefined;
  return (body: AstNode[], [start, end]: AddrRange, exit: number) => {
    if (!targets) {
      const all: number[] = [];
      forEachBranchTarget(root, (target) => all.push(target));
      targets = all;
    }
    const inside = (target: number) =>
      target !== exit && target >= start && target < end;
    let incoming = 0;
    for (const target of targets) if (inside(target)) incoming++;
    // Count edges, including repeated uses of the same AST object.
    if (incoming) {
      forEachBranchTarget(body, (target) => {
        if (inside(target)) incoming--;
      });
    }
    return incoming > 0;
  };
}

function exitJump(stmt: AstNode) {
  if (!(stmt instanceof IfNode) || stmt.elseBlock || stmt.swiftPattern) {
    return;
  }
  const tail = stmt.thenBlock.statements.at(-1);
  if (tail instanceof GotoNode) return tail;
}

function singleGotoBranch(stmt: AstNode): GotoNode | undefined {
  return stmt instanceof IfNode && stmt.thenBlock.statements.length === 1
    ? exitJump(stmt)
    : undefined;
}

/** The caller proves that no edge can bypass the first test. Keep its
 * jump node so outstanding references to the surviving edge stay valid. */
export function mergeExitGuards(
  first: AstNode | undefined,
  second: AstNode | undefined,
): boolean {
  if (!(first instanceof IfNode && second instanceof IfNode)) return false;
  const left = singleGotoBranch(first), right = singleGotoBranch(second);
  if (
    !left || !right || left.target !== right.target ||
    left.label !== right.label
  ) return false;
  first.addrRange = [
    first.addrRange[0],
    Math.max(first.addrRange[1], second.addrRange[1]),
  ];
  first.condition = new BinaryExpr(
    first.addrRange,
    BinaryOperator.LogOr,
    first.condition,
    second.condition,
  );
  return true;
}

/** Synthesizes if/else structures from CFG diamonds with condition facts. */
export class IfElseSynthesizer {
  private readonly blockIndexes = new WeakMap<
    IRFunction,
    {
      blocks: IRBasicBlock[];
      owners: Map<number, number | undefined>;
      joins: Map<IRBasicBlock, IRBasicBlock | undefined>;
    }
  >();

  private log = new Logger("IfElseSynthesizer");
  /** A compiler can place a cold arm after the return and jump back to
   * the start of the fallthrough block. Put the arm in its guard before
   * forward-skip recovery can turn the shared continuation into two copies.
   * The first surviving statement may follow several folded instructions,
   * so use the CFG's actual entry addresses to prove the join. */
  recoverColdArm(stmts: AstNode[], fn: IRFunction, arch: ArchModel): boolean {
    const back = stmts.at(-1);
    if (
      !(back instanceof GotoNode) ||
      back.label !== labelNameForAddr(back.target)
    ) return false;
    const join = fn.basicBlocks.get(back.target);
    if (
      !join || join.predecessors.size !== 2 || join.successors.size ||
      !join.instructions.at(-1)?.isReturn()
    ) return false;
    const cold = [...join.predecessors].find((b) => b.addr >= join.endAddr);
    if (
      !cold || cold.predecessors.size !== 1 || cold.successors.size !== 1 ||
      cold.instructions.at(-1)?.addr !== back.addrRange[0] ||
      !directBranch(cold, arch) ||
      cold.instructions.at(-1)?.opcode !== IROpcode.Jmp
    ) return false;
    const [head] = cold.predecessors;
    const branch = head.instructions.at(-1);
    if (
      branch?.opcode !== IROpcode.CJmp || branch.jump !== cold.addr ||
      branch.fail !== join.addr || head.endAddr !== join.addr ||
      !directBranch(head, arch)
    ) return false;
    const at = stmts.findIndex((s) =>
      s.addrRange[0] === branch.addr &&
      singleGotoBranch(s)?.target === cold.addr
    );
    const guard = stmts[at];
    if (!(guard instanceof IfNode)) return false;
    const start = stmts.findIndex((s, i) =>
      i > at && s.addrRange[0] >= cold.addr
    );
    if (
      start <= at + 1 || start >= stmts.length - 1 ||
      stmts[start - 1].kind !== AstKind.Return
    ) return false;
    const suffix = stmts.slice(at + 1, start);
    const body = stmts.slice(start, -1);
    const belongs = (s: AstNode, b: IRBasicBlock) =>
      s.addrRange[0] >= b.addr &&
      s.addrRange[0] < b.endAddr && s.addrRange[1] <= b.endAddr;
    if (
      !suffix.every((s) => belongs(s, join)) ||
      !body.every((s) => belongs(s, cold)) ||
      [...suffix.slice(0, -1), ...body].some((s) =>
        s.kind !== AstKind.Assignment && s.kind !== AstKind.ExprStmt
      )
    ) return false;
    // Also reject entries represented solely by source-level jumps or labels.
    if (entryCheck(stmts)(stmts.slice(at), [join.addr, cold.endAddr], -1)) {
      return false;
    }
    stmts.splice(start);
    guard.thenBlock = new BlockNode(this.rangeForStatements(body), body);
    return true;
  }

  /**
   * Replace gotos into a short straight-line region that ends in a return or
   * throw
   * (the classic merged branch-arm tail: `goto L; ... L: B; return`) with
   * the region's statements themselves. This is tail duplication, so it
   * needs no single-entry proof; the fallthrough copy stays in place and
   * any copy left unreachable is pruned afterwards. Turns the goto/label
   * soup of merged call tails into plain structured arms.
   */
  /**
   * `continuePastArm`: let a region that runs off the end of an if-arm
   * continue with the parent's tail (gcc merges arms into one return).
   * Managed-code idiom recovery (Kotlin `when`) needs those gotos intact.
   */
  inlineReturnRegions(
    stmts: AstNode[],
    maxStatements = 5,
    continuePastArm = true,
  ): boolean {
    if (maxStatements <= 0) return false;
    maxStatements = Math.floor(maxStatements);
    let changed = false;
    for (let pass = 0; pass < 8; pass++) {
      const sites = gotoSites(stmts);
      if (sites.length === 0) break;
      // Resolve every region against the pristine list BEFORE splicing:
      // inlined copies break the address ordering the lookup relies on.
      const continuations = continuePastArm
        ? new Map<AstNode[], Landing>()
        : undefined;
      const lookup = this.indexLandings(stmts, continuations);
      const regions = new Map<number, AstNode[] | undefined>();
      // Keep a shared decision in one place. Different entry addresses
      // can lead through the same conditional on the way to a return.
      const seen = new Set<AstNode>();
      const shared = new Set<AstNode>();
      const resolved = sites
        .map((site) => {
          const target = site.jump.target;
          if (!regions.has(target)) {
            const landing = lookup(target);
            regions.set(
              target,
              landing && !landing.ambiguous
                ? this.returnRegionAt(
                  landing.deepest,
                  maxStatements,
                  continuations,
                )
                : undefined,
            );
          }
          const region = regions.get(target);
          if (this.log.debugEnabled()) {
            this.log.debug(
              `return-region for goto 0x${target.toString(16)}: ${
                region ? region.length + " stmts" : "none"
              }`,
            );
          }
          for (const stmt of region ?? []) {
            if (stmt.kind !== AstKind.If) continue;
            if (seen.has(stmt)) shared.add(stmt);
            seen.add(stmt);
          }
          return { site, region };
        })
        .filter((entry): entry is typeof entry & { region: AstNode[] } =>
          entry.region !== undefined &&
          !entry.region.includes(entry.site.jump) &&
          !entry.region.some((stmt) => shared.has(stmt))
        );
      if (resolved.length === 0) break;
      // Reverse order: splicing extra statements shifts later indices in
      // the same list.
      const incomingTargets = collectBranchTargets(stmts);
      for (const { site, region } of resolved.reverse()) {
        // Tail duplication must copy: later passes rewrite nodes in place,
        // and one copy's rewrite must not leak into the others.
        const jump = site.jump;
        const copies = region.map((stmt) => cloneAst(stmt));
        // Other branches can still enter the jump instruction being replaced.
        if (
          incomingTargets.delete(jump.addrRange[0]) &&
          !lookup(jump.addrRange[0])?.statements.some((n) =>
            !(n instanceof GotoNode)
          )
        ) {
          copies.unshift(
            new LabelNode(
              [jump.addrRange[0], jump.addrRange[0]],
              labelNameForAddr(jump.addrRange[0]),
            ),
          );
        }
        site.list.splice(site.idx, 1, ...copies);
        changed = true;
      }
    }
    if (changed) this.pruneUnreachableTails(stmts);
    return changed;
  }

  /**
   * Move a tail region only one goto reaches (nothing falls into it: the
   * statement before it returns or jumps away) to that goto. gcc lays out
   * a cold case's loop after the function's returns and enters it with a
   * forward jump; unlike return-tail inlining this duplicates nothing, so
   * no size limit applies.
   */
  relocateSingleEntryTails(stmts: AstNode[]): boolean {
    // Counting direct goto sites cannot establish unique ownership when
    // the same tail may also be entered through a dispatch table.
    if (
      someAst(stmts, (n) => n instanceof CallExpr && !!n.branchTargets?.length)
    ) return false;
    let changed = false;
    for (let pass = 0; pass < 8; pass++) {
      const sites = gotoSites(stmts);
      if (sites.length === 0) break;
      const targets = new Map<number, number>();
      for (const { jump: { target } } of sites) {
        targets.set(target, (targets.get(target) ?? 0) + 1);
      }
      const lookup = this.indexLandings(stmts);
      let moved = false;
      for (const site of sites) {
        const jump = site.jump;
        if (targets.get(jump.target) !== 1) continue;
        const entry = lookup(jump.target);
        const landing = entry && !entry.ambiguous ? entry.deepest : undefined;
        if (!landing || landing.list === site.list) continue;
        const { list, index } = landing;
        const before = list[index - 1];
        if (
          index === 0 || !before ||
          (before.kind !== AstKind.Return && before.kind !== AstKind.Goto &&
            before.kind !== AstKind.Throw)
        ) {
          continue;
        }
        // The region runs to the end of its list; no other goto may land
        // inside it (its statements would then have two entries).
        const region = list.slice(index);
        const regionStart = region[0].addrRange[0];
        const regionEnd = Math.max(...region.map((s) => s.addrRange[1]));
        let otherEntry = false;
        for (const target of targets.keys()) {
          if (
            target !== jump.target && target >= regionStart &&
            target < regionEnd
          ) {
            otherEntry = true;
            break;
          }
        }
        if (otherEntry || someAst(region, (n) => n === jump)) {
          continue;
        }
        list.splice(index, region.length);
        site.list.splice(site.idx, 1, ...region);
        moved = true;
        changed = true;
        break;
      }
      if (!moved) break;
    }
    return changed;
  }

  /**
   * `if (A) goto X; if (B) {T} else {X: E}` tests a short-circuit
   * condition: `if (!A && B) {T} else {E}`. Landing on the then-arm
   * instead reads `if (A || B) {T} else {E}`.
   */
  synthesizeShortCircuits(
    stmts: AstNode[],
    root: AstNode[] = stmts,
    targets = [...collectBranchTargets(root)],
  ): boolean {
    let changed = false;
    for (let i = 0; i < stmts.length; i++) {
      for (const child of childStatementLists(stmts[i])) {
        changed = this.synthesizeShortCircuits(child, root, targets) || changed;
      }
      const guard = stmts[i];
      const test = stmts[i + 1];
      if (!test || guard.kind !== AstKind.If || test.kind !== AstKind.If) {
        continue;
      }
      const jump = singleGotoBranch(guard);
      if (!jump) continue;
      const arms = test as IfNode;
      // An edge into the second test bypasses the first condition. Include
      // addresses of setup instructions already folded into the test.
      const range: AddrRange = [guard.addrRange[0], test.addrRange[1]];
      if (
        test.addrRange[0] <= range[0] ||
        targets.some((t) => t > range[0] && t <= test.addrRange[0])
      ) continue;
      const a = (guard as IfNode).condition;
      if (mergeExitGuards(guard, test)) {
        stmts.splice(i + 1, 1);
        changed = true;
        i--;
        continue;
      }
      const landing = this.findLandingStatement(root, jump.target);
      if (!landing || landing.index !== 0) continue;
      const armList = landing.list;
      const lands = armList === arms.thenBlock.statements
        ? "then"
        : armList === arms.elseBlock?.statements
        ? "else"
        : undefined;
      if (!lands) continue;
      if (collectBranchTargets(root, jump).has(jump.target)) continue;
      let condition: ExprNode | undefined;
      if (lands === "else") {
        const notA = invertCondition(a, true);
        if (!notA) continue;
        condition = new BinaryExpr(
          range,
          BinaryOperator.LogAnd,
          notA,
          arms.condition,
        );
      } else {
        condition = new BinaryExpr(
          range,
          BinaryOperator.LogOr,
          a,
          arms.condition,
        );
      }
      stmts.splice(
        i,
        2,
        new IfNode(range, condition, arms.thenBlock, arms.elseBlock),
      );
      changed = true;
      i--;
    }
    return changed;
  }

  inlineLoopContinueRegions(stmts: AstNode[]): boolean {
    let changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === AstKind.Loop) {
        const body = (stmt as LoopNode).body.statements;
        changed = this.inlineContinueRegionsInBody(body) || changed;
        changed = this.inlineLoopContinueRegions(body) || changed;
        continue;
      }
      for (const child of childStatementLists(stmt)) {
        changed = this.inlineLoopContinueRegions(child) || changed;
      }
    }
    return changed;
  }

  private inlineContinueRegionsInBody(body: AstNode[]): boolean {
    const sites = gotoSites(body, "continue");
    // Lists whose end is the end of the loop body: falling off them is a
    // `continue`. The body itself, and the last statement's own tails.
    const tails = new Set<AstNode[]>();
    const markTails = (list: AstNode[]): void => {
      tails.add(list);
      const last = list[list.length - 1];
      if (last && last.kind !== AstKind.Loop) {
        for (const child of childStatementLists(last)) markTails(child);
      }
    };
    markTails(body);
    let changed = false;
    // An inlined copy keeps the addresses of its region. Find every landing
    // first, or a later jump would land on the copy.
    if (!sites.length) return false;
    const lookup = this.indexLandings(body);
    const landings = new Map(
      sites.map((site) => {
        const found = lookup(site.jump.target);
        return [
          site,
          found && !found.ambiguous
            ? { list: found.deepest.list, stmt: found.deepest.statement }
            : undefined,
        ];
      }),
    );
    for (const site of sites.reverse()) {
      const jump = site.jump;
      const landing = landings.get(site);
      if (!landing || !tails.has(landing.list)) continue;
      const list = landing.list;
      const start = list.indexOf(landing.stmt);
      if (start < 0 || list === site.list && start > site.idx) continue;
      const region = list.slice(start);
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
        ...region.map((s) => cloneAst(s)),
        new ContinueNode(jump.addrRange),
      );
      changed = true;
    }
    if (!changed) return false;
    // Settle jumps over tails that were all inlined. Otherwise the original
    // region looks unreachable and one of its copies would get the label.
    const targets = collectBranchTargets(body);
    for (const site of sites) {
      const { list, jump } = site;
      const landing = landings.get(site);
      const from = list.indexOf(jump);
      const to = landing?.list === list ? list.indexOf(landing.stmt) : -1;
      if (from < 0 || to <= from) continue;
      const end = landing!.stmt.addrRange[0];
      if (
        [...targets].some((target) =>
          target > jump.addrRange[0] && target < end && target !== jump.target
        )
      ) continue;
      list.splice(from, to - from);
    }
    this.pruneUnreachableTails(body);
    return changed;
  }

  /**
   * Drop the fallthrough goto of arms that consist of one assignment to a
   * selected register (`if (c) { r = a; goto J; } else { r = b; } J:`), the
   * branch form of a conditional move.
   */
  dropSelectArmFallthroughGotos(
    stmts: AstNode[],
    isSelectTarget: (register: string) => boolean,
  ): boolean {
    return this.dropFallthroughGotos(stmts, stmts, isSelectTarget);
  }

  /** A branch over statements removed by simplification can now land on
   * its own continuation. Remove it before inlining can clone that tail.
   * Keep the test's effects and do not bypass an independently entered jump. */
  dropEmptySkips(stmts: AstNode[]): void {
    const targets = collectBranchTargets(stmts);
    if (!targets.size) return;
    const lookup = this.indexLandings(stmts);
    const visit = (list: AstNode[]) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        const jump = singleGotoBranch(stmt);
        if (!jump) {
          for (const child of childStatementLists(stmt)) visit(child);
          continue;
        }
        if (
          jump.target <= jump.addrRange[0] ||
          jump.label !== labelNameForAddr(jump.target) ||
          targets.has(jump.addrRange[0]) || targets.has(stmt.addrRange[0])
        ) continue;
        const landing = lookup(jump.target);
        if (
          !landing || landing.ambiguous || landing.deepest.list !== list ||
          landing.deepest.statement !== list[i + 1]
        ) continue;
        dropRedundantGuard(list, i--);
      }
    };
    visit(stmts);
  }

  /** Early select recovery only admits a single register assignment.
   * Both stages require the same unambiguous destination. */
  dropFallthroughGotos(
    stmts: AstNode[],
    root: AstNode[] = stmts,
    isSelectTarget?: (name: string) => boolean,
  ): boolean {
    let lookup: ReturnType<IfElseSynthesizer["indexLandings"]> | undefined;
    const removed = new WeakSet<AstNode>();
    const landsAt = (
      target: number,
      list: AstNode[],
      index: number,
    ): boolean => {
      const entry = (lookup ??= this.indexLandings(root))(target);
      if (!entry) return false;
      // Removing other gotos cannot displace an unambiguous surviving
      // landing. Use statement identity because list indices may shift.
      if (!entry.ambiguous && !removed.has(entry.deepest.statement)) {
        return entry.deepest.list === list &&
          entry.deepest.statement === list[index];
      }
      const landing = this.findLandingStatement(root, target);
      return landing !== undefined && landing.list === list &&
        landing.index === index;
    };
    let changed = false;
    const visit = (list: AstNode[]) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i], next = list[i + 1];
        // A rotated loop can start at its body only if the jump
        // does not bypass an initializer.
        if (
          !isSelectTarget && stmt instanceof GotoNode &&
          next instanceof LoopNode &&
          next.loopType === LoopType.DoWhile && !next.init &&
          landsAt(stmt.target, next.body.statements, 0)
        ) {
          removed.add(stmt);
          list.splice(i--, 1);
          changed = true;
          continue;
        }
        if (stmt instanceof IfNode && next) {
          for (const arm of [stmt.thenBlock, stmt.elseBlock]) {
            if (!arm) continue;
            const body = arm.statements, last = body.at(-1);
            if (!(last instanceof GotoNode)) continue;
            if (isSelectTarget) {
              const set = body[0];
              if (
                body.length !== 2 || !(set instanceof AssignmentNode) ||
                set.indirectStore ||
                !(set.target instanceof VarRefExpr) ||
                !isSelectTarget(set.target.name)
              ) continue;
            }
            if (!landsAt(last.target, list, i + 1)) continue;
            removed.add(last);
            body.pop();
            changed = true;
          }
        }
        for (const child of childStatementLists(stmt)) visit(child);
      }
    };
    visit(stmts);
    return changed;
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
    landing: Landing,
    maxStatements: number,
    continuations?: ReadonlyMap<AstNode[], Landing>,
  ): AstNode[] | undefined {
    const out: AstNode[] = [];
    let cost = 0;
    // A region that runs off the end of an if-arm continues with the
    // statements after that if in the parent list.
    let list = landing.list;
    let index = landing.index;
    let continued = false;
    while (list) {
      for (; index < list.length; index++) {
        const s = list[index];
        const statementCost = this.statementTreeSize(s);
        if (cost + statementCost > maxStatements) return undefined;
        out.push(s);
        cost += statementCost;
        if (s.kind === AstKind.Return || s.kind === AstKind.Throw) return out;
        if (
          s.kind !== AstKind.Assignment &&
          s.kind !== AstKind.ExprStmt &&
          s.kind !== AstKind.VariableDecl &&
          (s.kind !== AstKind.If || continued ||
            this.containsNonlocalControl(s))
        ) {
          return undefined;
        }
      }
      // Only a plain statement tail continues past its arm: a region with
      // nested conditionals is a shape later idiom recovery may still need
      // (Kotlin `when` range checks).
      if (!continuations || out.some((s) => s.kind === AstKind.If)) {
        return undefined;
      }
      const next = continuations.get(list);
      if (!next) return undefined;
      list = next.list;
      index = next.index;
      continued = true;
    }
    return undefined;
  }

  /** Shared address lookup over the current statement tree. */
  private indexLandings(
    stmts: AstNode[],
    continuations?: Map<AstNode[], Landing>,
  ): (target: number) => IndexedLanding | undefined {
    const entries = new Map<number, IndexedLanding>();
    const walk = (list: AstNode[], depth: number): void => {
      for (let index = 0; index < list.length; index++) {
        const stmt = list[index];
        const addr = stmt.addrRange?.[0];
        if (typeof addr === "number" && !Number.isNaN(addr)) {
          const entry = entries.get(addr);
          if (entry) {
            entry.statements.push(stmt);
            if (depth > entry.depth) {
              entry.deepest = { list, index, statement: stmt };
              entry.depth = depth;
              entry.ambiguous = false;
            } else if (depth === entry.depth) entry.ambiguous = true;
          } else {
            entries.set(addr, {
              deepest: { list, index, statement: stmt },
              depth,
              ambiguous: false,
              statements: [stmt],
            });
          }
        }
        if (continuations && stmt instanceof IfNode) {
          const next = { list, index: index + 1 };
          continuations.set(stmt.thenBlock.statements, next);
          if (stmt.elseBlock) {
            continuations.set(stmt.elseBlock.statements, next);
          }
        }
        for (const child of childStatementLists(stmt)) walk(child, depth + 1);
      }
    };
    walk(stmts, 0);
    const addresses = [...entries.keys()].sort((a, b) => a - b);
    return (target) => {
      if (Number.isNaN(target)) return undefined;
      let low = 0;
      let high = addresses.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (addresses[middle] < target) low = middle + 1;
        else high = middle;
      }
      return entries.get(addresses[low]);
    };
  }

  /** Count nested statements so one large structured node cannot evade caps. */
  private statementTreeSize(node: AstNode): number {
    return 1 + childStatementLists(node).reduce(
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
    return childStatementLists(node).some((list) =>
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
        for (const child of childStatementLists(stmt)) {
          walk(child, depth + 1);
        }
      }
    };
    walk(stmts, 0);
    return best && !ambiguous
      ? { list: best.list, index: best.index }
      : undefined;
  }

  /**
   * Remove top-level statements that follow a return or goto and are not
   * the target of any remaining goto: leftovers of inlined regions.
   */
  private pruneUnreachableTails(stmts: AstNode[]): void {
    const targets = collectBranchTargets(stmts);

    // A goto lands on the FIRST statement at or after its target (exact
    // addresses may belong to folded instructions), so mark entry
    // statements by identity, not by address equality.
    const entryStmts = new Set<AstNode>();
    if (targets.size > 0) {
      const lookup = this.indexLandings(stmts);
      for (const target of targets) {
        const entry = lookup(target);
        if (!entry) continue;
        if (entry.ambiguous) {
          // Ordered effects and copied tails can share a machine address.
          for (const stmt of entry.statements) entryStmts.add(stmt);
        } else {
          const { list, index } = entry.deepest;
          entryStmts.add(list[index]);
        }
      }
    }
    // A goto into a nested body (gcc enters a rotated loop at its
    // condition) keeps every enclosing statement reachable too.
    const markAncestors = (list: AstNode[]): boolean => {
      let reachable = false;
      for (const stmt of list) {
        let inside = false;
        for (const child of childStatementLists(stmt)) {
          if (markAncestors(child)) inside = true;
        }
        if (inside) entryStmts.add(stmt);
        if (inside || entryStmts.has(stmt)) reachable = true;
      }
      return reachable;
    };
    markAncestors(stmts);

    const pruneList = (list: AstNode[]): void => {
      for (const stmt of list) {
        for (const child of childStatementLists(stmt)) pruneList(child);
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
          typeof addr !== "number" || addr < 0 ||
          addr === 0 && stmt.addrRange[1] === 0 || entryStmts.has(stmt)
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
    entered = entryCheck(stmts),
  ): boolean {
    let changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === AstKind.Loop) {
        changed = this.synthesizeForwardBranches(
          (stmt as LoopNode).body.statements,
          allowBooleanConditions,
          true,
          entered,
        ) || changed;
        continue;
      }
      for (const child of childStatementLists(stmt)) {
        changed = this.synthesizeForwardBranchesInLoops(
          child,
          allowBooleanConditions,
          entered,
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
    requireExactTarget = false,
    entered = entryCheck(stmts),
  ): boolean {
    let changed = false;

    for (const stmt of stmts) {
      for (const child of childStatementLists(stmt)) {
        changed = this.synthesizeForwardBranches(
          child,
          allowBooleanConditions,
          requireExactTarget || stmt.kind === AstKind.Loop,
          entered,
        ) || changed;
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      const jump = exitJump(stmt);
      if (!jump) continue;
      const target = jump.target;
      const single = stmt instanceof IfNode &&
        stmt.thenBlock.statements.length === 1;
      if (single && target <= stmt.addrRange[0]) continue;
      let end = stmts.findIndex((candidate, idx) =>
        idx > i &&
        (single
          ? candidate.addrRange[0] >= target
          : candidate.addrRange[0] === target)
      );
      if (!single && end < 0) {
        const landing = this.findLandingStatement(stmts, target);
        if (landing?.list === stmts) end = landing.index;
      }
      if (end <= i + 1) continue;
      // A physical address inside a loop or another if may enter its
      // interior, not the continuation of the whole statement.
      if (
        single && (requireExactTarget && stmts[end].addrRange[0] !== target ||
          stmts.slice(i + 1, end).some((s) =>
            s instanceof IfNode &&
            s.addrRange[0] < target && target < s.addrRange[1]
          ))
      ) continue;
      if (
        !this.foldExit(stmts, i, end, jump, allowBooleanConditions, entered)
      ) continue;
      changed = true;
      for (const child of childStatementLists(stmts[i])) {
        this.synthesizeForwardBranches(
          child,
          allowBooleanConditions,
          requireExactTarget,
          entered,
        );
      }
    }
    return changed;
  }

  private closedArm(child: AstNode[], movingSelect = false): boolean {
    return !someAst(child, (node) =>
      node instanceof LabelNode ||
      movingSelect && node.kind === AstKind.VariableDecl ||
      node instanceof GotoNode && node.label !== labelNameForAddr(node.target));
  }

  /** if (a) goto T; F; goto X; T: S; X: becomes if (a) S else F.
   * A taken arm with a prefix can jump past another entry in S.
   * Keep that edge and its labels until the nested diamond is visited. */
  private foldLabeledDiamond(
    list: AstNode[],
    index: number,
    continuation: LabelNode | undefined,
    entered: ReturnType<typeof entryCheck>,
  ) {
    const guard = list[index];
    const jump = exitJump(guard);
    if (!(guard instanceof IfNode) || !jump) return false;
    const matches = (node: AstNode | undefined, edge: GotoNode) =>
      node instanceof LabelNode &&
      node.name === edge.label && node.addrRange[0] === edge.target;
    const landing = list.findIndex((node, i) =>
      i > index && matches(node, jump)
    );
    if (landing < index + 2) return false;
    let start = landing;
    while (start > index + 1 && !(list[start - 1] instanceof GotoNode)) start--;
    const skip = list[start - 1];
    if (!(skip instanceof GotoNode && list[start] instanceof LabelNode)) {
      return false;
    }
    const end = matches(continuation, skip)
      ? list.length
      : list.findIndex((node, i) => i > landing && matches(node, skip));
    if (end <= landing) return false;
    const region = list.slice(index, end);
    if (
      someAst(
        region,
        (n) => n.kind === AstKind.VariableDecl || n.kind === AstKind.Try,
      ) ||
      entered(
        region,
        this.rangeForStatements(list.slice(index, start)),
        skip.target,
      ) ||
      entered(
        region,
        this.rangeForStatements(list.slice(start, end)),
        skip.target,
      )
    ) return false;
    const fallback = list.slice(index + 1, start - 1);
    const taken = guard.thenBlock.statements;
    if (start === landing) taken.pop();
    taken.push(...list.slice(start, end));
    if (fallback.length) {
      guard.elseBlock = new BlockNode(
        this.rangeForStatements(fallback),
        fallback,
      );
    }
    guard.thenBlock.addrRange = this.rangeForStatements(taken);
    guard.addrRange = this.rangeForStatements(region);
    list.splice(index + 1, end - index - 1);
    return true;
  }

  /**
   * Structure guards that escape a nested if-arm. VM bytecode commonly uses
   * this shape. For native code require a resolved continuation label
   * and no entry into the arm.
   */
  synthesizeEscapingArmBranches(
    stmts: AstNode[],
    labeled = false,
    entered = entryCheck(stmts),
    continuation?: LabelNode,
  ): boolean {
    let changed = false;
    for (let index = 0; index < stmts.length; index++) {
      const stmt = stmts[index];
      if (
        labeled && this.foldLabeledDiamond(stmts, index, continuation, entered)
      ) changed = true;
      // A shared final select can live on the two fallthrough paths.
      // Require a resolved exit in each arm so this cannot grow a tree
      // of copies or introduce work on a path that skipped the select.
      const select = stmts[index + 1], exit = stmts[index + 2];
      if (
        labeled && stmt instanceof IfNode && stmt.elseBlock &&
        select instanceof AssignmentNode && !select.indirectStore &&
        select.target instanceof VarRefExpr &&
        select.value instanceof ConditionalExpr &&
        exit instanceof LabelNode &&
        exit.name === labelNameForAddr(exit.addrRange[0]) &&
        !containsObservableEffect(select, () => false, true) &&
        [stmt.thenBlock, stmt.elseBlock].every((arm) =>
          arm.statements.some((s) =>
            singleGotoBranch(s)?.label === exit.name
          ) &&
          this.closedArm(arm.statements, true)
        )
      ) {
        stmt.thenBlock.statements.push(select);
        stmt.elseBlock.statements.push(cloneAst(select));
        stmts.splice(index + 1, 1);
        changed = true;
      }
      for (const child of childStatementLists(stmt)) {
        const next = stmts[index + 1];
        changed = this.synthesizeEscapingArmBranches(
          child,
          labeled,
          entered,
          stmt instanceof IfNode && next instanceof LabelNode
            ? next
            : undefined,
        ) || changed;
        if (
          labeled && (!(next instanceof LabelNode) ||
            next.name !== labelNameForAddr(next.addrRange[0]) ||
            !this.closedArm(child))
        ) continue;
        const continuation = next?.addrRange?.[0];
        if (stmt.kind === AstKind.If && typeof continuation === "number") {
          changed = this.synthesizeEscapingArmBranchesTo(
            child,
            continuation,
            entered,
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
    entered: ReturnType<typeof entryCheck>,
  ): boolean {
    let changed = false;
    for (let index = stmts.length - 1; index >= 0; index--) {
      const jump = exitJump(stmts[index]);
      if (
        jump?.target === continuation &&
        this.foldExit(stmts, index, stmts.length, jump, true, entered)
      ) changed = true;
    }
    return changed;
  }

  /** A bare jump guards the skipped statements. When the taken arm
   * already does work, keep it and use the skipped region as its else. */
  private foldExit(
    stmts: AstNode[],
    index: number,
    end: number,
    jump: GotoNode,
    allowBoolean: boolean,
    entered: ReturnType<typeof entryCheck>,
  ): boolean {
    const guard = stmts[index] as IfNode;
    const taken = guard.thenBlock.statements;
    const start = index + 1;
    if (start === end) {
      if (taken.length === 1) dropRedundantGuard(stmts, index);
      else taken.pop();
      return true;
    }
    // An enclosing continuation can lie beyond unrelated sibling blocks.
    const skipped = stmts.slice(start, end);
    const range = this.rangeForStatements(skipped);
    if (entered(skipped, range, jump.target)) return false;
    const single = taken.length === 1;
    let condition = single
      ? invertCondition(guard.condition, allowBoolean)
      : guard.condition;
    if (!condition) return false;
    // Consecutive branches to the same continuation test one conjunction.
    // Join them before nesting the skipped body hides the second target.
    // Check entries into folded setup as well as the comparisons themselves.
    let prefix = 0;
    while (single && prefix + 1 < skipped.length) {
      const next = skipped[prefix];
      const edge = singleGotoBranch(next);
      if (
        !(next instanceof IfNode) || !edge || edge.target !== jump.target ||
        edge.label !== jump.label || next.addrRange[0] <= guard.addrRange[0] ||
        entered([], [guard.addrRange[0] + 1, next.addrRange[1]], jump.target)
      ) break;
      const right = invertCondition(next.condition, allowBoolean);
      if (!right) break;
      condition = new BinaryExpr(
        [guard.addrRange[0], next.addrRange[1]],
        BinaryOperator.LogAnd,
        condition,
        right,
      );
      prefix++;
    }
    stmts.splice(start, end - start);
    const work = skipped.slice(prefix);
    const block = new BlockNode(
      prefix ? this.rangeForStatements(work) : range,
      work,
    );
    if (single) {
      guard.condition = condition;
      guard.thenBlock = block;
    } else {
      taken.pop();
      guard.elseBlock = block;
    }
    guard.addrRange = [guard.addrRange[0], range[1]];
    return true;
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
    mapOperandFn: (op: IROperand) => ExprNode,
    recoverBranchCondition?: (branch: IRInstruction) => any,
  ): boolean {
    const { blocks, owners, joins } = this.blockIndex(irf);

    for (const bb of blocks) {
      const succs = Array.from(bb.successors).sort((a, b) => a.addr - b.addr);
      if (succs.length !== 2 || !this.hasConditionalJump(bb)) continue;

      if (!joins.has(bb)) {
        joins.set(bb, this.findNearestCommonJoin(succs[0], succs[1], bb));
      }
      const join = joins.get(bb);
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
        owners,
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
        ? recoverBranchCondition
          ? recoverBranchCondition(branchInst)
          : this.reconstructCondition(branchInst, insts, mapOperandFn)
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
          // The statement begins at its branch, not at the lowest arm
          // address (a goto can land inside an arm without landing here).
          branchInst?.addr ??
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
            (singleGotoBranch(s) !== undefined ||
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
    owners: Map<number, number | undefined>,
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
      const addr = stmts[i].addrRange[0];
      if (!owners.has(addr)) {
        owners.set(addr, this.findContainingBlockAddr(blocks, stmts[i]));
      }
      const blockAddr = owners.get(addr);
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

  /** Every diamond of every statement list asks for statement owners. */
  private blockIndex(irf: IRFunction) {
    let index = this.blockIndexes.get(irf);
    if (!index || index.blocks.length !== irf.basicBlocks.size) {
      index = {
        blocks: [...irf.basicBlocks.values()].sort((a, b) => a.addr - b.addr),
        owners: new Map(),
        joins: new Map(),
      };
      this.blockIndexes.set(irf, index);
    }
    return index;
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
    mapOperandFn: (op: IROperand) => ExprNode,
  ): BinaryExpr | undefined {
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
    mapOperandFn: (op: IROperand) => ExprNode,
  ): BinaryExpr | undefined {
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
