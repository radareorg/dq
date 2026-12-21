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
  dropRedundantGuard,
  someAst,
} from "../ast/AstTraversal.ts";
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
      const sites: Array<{ list: AstNode[]; idx: number }> = [];
      this.collectGotoSites(stmts, sites);
      if (sites.length === 0) break;
      // Resolve every region against the pristine list BEFORE splicing:
      // inlined copies break the address ordering the lookup relies on.
      const lookup = this.indexLandings(stmts);
      const regions = new Map<number, AstNode[] | undefined>();
      const resolved = sites
        .map((site) => {
          const target = (site.list[site.idx] as GotoNode).target;
          if (!regions.has(target)) {
            const landing = lookup(target);
            regions.set(
              target,
              landing && !landing.ambiguous
                ? this.returnRegionAt(
                  stmts,
                  landing.deepest,
                  maxStatements,
                  continuePastArm,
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
          return { site, region };
        })
        .filter((entry): entry is typeof entry & { region: AstNode[] } =>
          entry.region !== undefined &&
          !entry.region.includes(entry.site.list[entry.site.idx])
        );
      if (resolved.length === 0) break;
      // Reverse order: splicing extra statements shifts later indices in
      // the same list.
      const incomingTargets = collectBranchTargets(stmts);
      const ownedAddresses = new Set<number>();
      const collectOwners = (list: AstNode[]): void => {
        for (const stmt of list) {
          if (stmt.kind !== AstKind.Goto) ownedAddresses.add(stmt.addrRange[0]);
          for (const child of childStatementLists(stmt)) collectOwners(child);
        }
      };
      collectOwners(stmts);
      for (const { site, region } of resolved.reverse()) {
        // Tail duplication must copy: later passes rewrite nodes in place,
        // and one copy's rewrite must not leak into the others.
        const jump = site.list[site.idx] as GotoNode;
        const copies = region.map((stmt) => cloneAst(stmt));
        // Other branches can still enter the jump instruction being replaced.
        if (
          incomingTargets.has(jump.addrRange[0]) &&
          !ownedAddresses.has(jump.addrRange[0])
        ) {
          ownedAddresses.add(jump.addrRange[0]);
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
   * Loop-body counterpart of inlineReturnRegions: a goto into the tail of
   * its own loop body (statements that run and then fall into the latch)
   * is a branch arm ending in an implicit continue. Inline the tail plus
   * an explicit continue, then prune the copy left unreachable.
   */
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
      const sites: Array<{ list: AstNode[]; idx: number }> = [];
      this.collectGotoSites(stmts, sites);
      if (sites.length === 0) break;
      const targets = new Map<number, number>();
      for (const { list, idx } of sites) {
        const target = (list[idx] as GotoNode).target;
        targets.set(target, (targets.get(target) ?? 0) + 1);
      }
      const lookup = this.indexLandings(stmts);
      let moved = false;
      for (const site of sites) {
        const jump = site.list[site.idx] as GotoNode;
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
        if (otherEntry || region.some((s) => this.containsStatement(s, jump))) {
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

  private containsStatement(root: AstNode, needle: AstNode): boolean {
    if (root === needle) return true;
    for (const child of childStatementLists(root)) {
      if (child.some((stmt) => this.containsStatement(stmt, needle))) {
        return true;
      }
    }
    return false;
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
      const jump = this.singleGotoBranch(guard);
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
      const second = this.singleGotoBranch(test);
      if (
        second && second.target === jump.target && second.label === jump.label
      ) {
        stmts.splice(
          i,
          2,
          new IfNode(
            range,
            new BinaryExpr(range, BinaryOperator.LogOr, a, arms.condition),
            (guard as IfNode).thenBlock,
          ),
        );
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
      const sites: Array<{ list: AstNode[]; idx: number }> = [];
      this.collectGotoSites(root, sites);
      const others = sites.filter((site) =>
        (site.list[site.idx] as GotoNode).target === jump.target
      );
      if (others.length !== 1) continue;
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
    const sites: Array<{ list: AstNode[]; idx: number }> = [];
    this.collectGotoSites(body, sites);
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
    for (const site of sites.reverse()) {
      const jump = site.list[site.idx] as GotoNode;
      const landing = this.findLandingStatement(body, jump.target);
      if (!landing || !tails.has(landing.list)) continue;
      const list = landing.list;
      const start = landing.index;
      if (list === site.list && start > site.idx) continue;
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
        ...region,
        new ContinueNode(jump.addrRange),
      );
      changed = true;
    }
    if (changed) this.pruneUnreachableTails(body);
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
    let changed = false;
    const root = stmts;
    const visit = (list: AstNode[]): void => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        if (stmt.kind === AstKind.If) {
          const nextAddr = list[i + 1]?.addrRange?.[0];
          const node = stmt as IfNode;
          for (const arm of [node.thenBlock, node.elseBlock]) {
            const body = arm?.statements;
            if (!body || body.length !== 2) continue;
            const [assignment, last] = body;
            if (
              assignment.kind !== AstKind.Assignment ||
              !((assignment as AssignmentNode).target instanceof VarRefExpr) ||
              !isSelectTarget(
                ((assignment as AssignmentNode).target as VarRefExpr).name,
              ) ||
              last.kind !== AstKind.Goto ||
              typeof nextAddr !== "number" ||
              this.nearestStatementAddr(root, (last as GotoNode).target) !==
                nextAddr
            ) {
              continue;
            }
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
   * A goto at the tail of an if-arm that targets the statement directly
   * following the if is plain fallthrough: drop it.
   */
  dropFallthroughGotos(stmts: AstNode[], root: AstNode[] = stmts): boolean {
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
    return this.dropFallthroughInList(stmts, root, landsAt, removed);
  }

  private dropFallthroughInList(
    stmts: AstNode[],
    root: AstNode[],
    landsAt: (target: number, list: AstNode[], index: number) => boolean,
    removed: WeakSet<AstNode>,
  ): boolean {
    let changed = false;
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      // gcc enters a rotated loop by jumping to its condition, which the
      // loop synthesizer made the first statement of a do-while body: a
      // goto onto that statement from right before the loop is fallthrough.
      const next = stmts[i + 1];
      if (
        stmt.kind === AstKind.Goto && next instanceof LoopNode &&
        next.loopType === LoopType.DoWhile &&
        this.nearestStatementAddr(root, (stmt as GotoNode).target) ===
          next.body.statements[0]?.addrRange?.[0]
      ) {
        removed.add(stmt);
        stmts.splice(i, 1);
        i--;
        changed = true;
        continue;
      }
      if (stmt.kind === AstKind.If) {
        const next = stmts[i + 1];
        const node = stmt as IfNode;
        for (const arm of [node.thenBlock, node.elseBlock]) {
          const list = arm?.statements;
          const last = list?.[list.length - 1];
          // The target may sit in a gap (its leading instructions were
          // prologue or spill noise): it is fallthrough when the statement
          // the goto lands on IS the one following the if, not one nested
          // inside it (an else-body that happens to start the if's range).
          if (last?.kind !== AstKind.Goto || !next) continue;
          if (landsAt((last as GotoNode).target, stmts, i + 1)) {
            removed.add(last);
            list!.pop();
            changed = true;
          }
        }
      }
      for (const child of childStatementLists(stmt)) {
        changed = this.dropFallthroughInList(child, root, landsAt, removed) ||
          changed;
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
      for (const child of childStatementLists(stmt)) {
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
    landing: Landing,
    maxStatements: number,
    continuePastArm = true,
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
      if (!continuePastArm || out.some((s) => s.kind === AstKind.If)) {
        return undefined;
      }
      const next = this.continuationAfter(stmts, list);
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

  /**
   * Where control goes after falling off the end of `list`: the statement
   * following the if that owns it. Loop bodies and switch cases continue
   * elsewhere and yield nothing.
   */
  private continuationAfter(
    root: AstNode[],
    list: AstNode[],
  ): { list: AstNode[]; index: number } | undefined {
    const find = (
      parent: AstNode[],
    ): { list: AstNode[]; index: number } | undefined => {
      for (let i = 0; i < parent.length; i++) {
        const stmt = parent[i];
        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          if (
            node.thenBlock.statements === list ||
            node.elseBlock?.statements === list
          ) {
            return { list: parent, index: i + 1 };
          }
        }
        for (const child of childStatementLists(stmt)) {
          const found = find(child);
          if (found) return found;
        }
      }
      return undefined;
    };
    return find(root);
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
        for (const child of childStatementLists(stmt)) walk(child);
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
  ): boolean {
    let changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === AstKind.Loop) {
        changed = this.synthesizeForwardBranches(
          (stmt as LoopNode).body.statements,
          allowBooleanConditions,
          true,
        ) || changed;
        continue;
      }
      for (const child of childStatementLists(stmt)) {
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
    requireExactTarget = false,
  ): boolean {
    let changed = false;

    for (const stmt of stmts) {
      for (const child of childStatementLists(stmt)) {
        changed = this.synthesizeForwardBranches(
          child,
          allowBooleanConditions,
          requireExactTarget || stmt.kind === AstKind.Loop,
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
                requireExactTarget,
              );
              this.synthesizeForwardBranches(
                elseStatements,
                allowBooleanConditions,
                requireExactTarget,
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
      // A loop's physical span can contain shared exits outside its body.
      if (
        requireExactTarget && stmts[targetIdx].addrRange[0] !== branch.target
      ) continue;
      // A target strictly inside a skipped if/else enters one of its arms
      // midway; that is no skip of the whole statement. (A switch's default
      // arm is the natural landing for skipping its dispatch.)
      if (
        stmts.slice(i + 1, targetIdx).some((s) =>
          s.kind === AstKind.If &&
          s.addrRange[0] < branch.target && branch.target < s.addrRange[1]
        )
      ) {
        continue;
      }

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

      const condition = invertCondition(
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
        requireExactTarget,
      );
    }

    return changed;
  }

  /**
   * Structure guards that escape a nested if-arm. VM bytecode commonly uses
   * this shape. For native code require a resolved continuation label
   * and no entry into the arm.
   */
  synthesizeEscapingArmBranches(stmts: AstNode[], labeled = false): boolean {
    let changed = false;
    for (let index = 0; index < stmts.length; index++) {
      const stmt = stmts[index];
      for (const child of childStatementLists(stmt)) {
        changed = this.synthesizeEscapingArmBranches(child, labeled) || changed;
        const next = stmts[index + 1];
        if (
          labeled && (!(next instanceof LabelNode) ||
            next.name !== labelNameForAddr(next.addrRange[0]) ||
            someAst(child, (node) =>
              node instanceof LabelNode ||
              node instanceof GotoNode &&
                node.label !== labelNameForAddr(node.target)))
        ) continue;
        const continuation = next?.addrRange?.[0];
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
        dropRedundantGuard(stmts, index);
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
      const condition = invertCondition(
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
    // A goto can only occur in a statement list. Avoid rescanning every
    // expression in the function for each candidate forward branch.
    const pending = childStatementLists(node);
    if (node instanceof GotoNode) {
      return node.target >= startAddr && node.target < endAddr;
    }
    while (pending.length) {
      for (const child of pending.pop()!) {
        if (child instanceof GotoNode) {
          if (child.target >= startAddr && child.target < endAddr) return true;
        } else {
          for (const list of childStatementLists(child)) pending.push(list);
        }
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
