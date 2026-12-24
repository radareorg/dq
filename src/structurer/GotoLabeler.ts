import { directBranch } from "../analysis/DirectBranch.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { type IRBasicBlock, IROpcode } from "../ir/IR.ts";
import {
  AstKind,
  AstNode,
  BlockNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  collectBranchTargets,
  dropRedundantGuard,
  forEachStatementList,
  gotoSites,
} from "../ast/AstTraversal.ts";

/**
 * Materializes labels for unresolved intra-function jumps.
 */
export class GotoLabeler {
  /**
   * Point jumps past blocks that only jump again. Such a block leaves no
   * statement of its own, so a label for it could land on unrelated code.
   * Run it after loop recovery, which identifies a loop by its tail jump.
   */
  threadJumps(
    stmts: AstNode[],
    blocks: ReadonlyMap<number, IRBasicBlock>,
    arch = new ArchModel(),
  ): void {
    const next = (addr: number): number | undefined => {
      const block = blocks.get(addr);
      const jump = block?.instructions[0];
      if (
        !block || !jump || block.instructions.length !== 1 ||
        block.successors.size !== 1 || jump.opcode !== IROpcode.Jmp ||
        !directBranch(block, arch)
      ) return;
      const [successor] = block.successors;
      if (blocks.get(successor.addr) === successor) return successor.addr;
    };
    const sites = gotoSites(stmts);
    const present = new Set(sites.map(({ jump }) => jump.addrRange[0]));
    for (const { jump } of sites) {
      // The label can land on the jump itself while that is still there.
      if (present.has(jump.target)) continue;
      const seen = new Set([jump.target]);
      let target = jump.target;
      for (let to = next(target); to !== undefined; to = next(target)) {
        if (seen.has(to)) {
          target = jump.target;
          break;
        }
        seen.add(target = to);
      }
      if (target === jump.target) continue;
      jump.target = target;
      jump.label = labelNameForAddr(target);
    }
  }

  labelGotos(
    root: BlockNode,
    blocks?: ReadonlyMap<number, IRBasicBlock>,
    simplify?: (statements: AstNode[]) => void,
  ): void {
    const targets = collectBranchTargets(root.statements);
    if (targets.size === 0) return;
    const preexisting = new Set<AstNode>();
    const surviving = new Set<number>();
    forEachStatementList(root.statements, (list) => {
      for (const node of list) {
        if (node instanceof LabelNode) preexisting.add(node);
        surviving.add(node.addrRange[0]);
      }
    });
    // A folded block entry can be covered by both arms of an if after
    // tail duplication. Only a statement in the destination block gives
    // evidence for which arm owns the label.
    const landings = new Map<number, number>();
    for (const target of targets) {
      const first = !surviving.has(target)
        ? blocks?.get(target)?.instructions.find(
          (inst) => surviving.has(inst.addr),
        )
        : undefined;
      landings.set(target, first?.addr ?? target);
    }
    const exactLists = this.indexExactTargets(
      root.statements,
      new Set(landings.values()),
    );
    const placed = new Set<string>();
    for (const target of Array.from(targets).sort((a, b) => a - b)) {
      // A target outside the recovered CFG is unresolved. Placing it at
      // the next statement or function end would invent a fallthrough.
      if (blocks && !blocks.has(target) && !surviving.has(target)) continue;
      const landing = landings.get(target)!;
      this.insertLabel(
        root.statements,
        target,
        placed,
        exactLists.get(landing),
        landing,
      );
    }
    this.removeFallthroughGotos(root.statements);
    simplify?.(root.statements);
    const remaining = new Set(
      [...collectBranchTargets(root.statements)].map(labelNameForAddr),
    );
    forEachStatementList(root.statements, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const node = list[i];
        if (
          node instanceof LabelNode && !preexisting.has(node) &&
          placed.has(node.name) &&
          !remaining.has(node.name)
        ) list.splice(i, 1);
      }
    });
  }

  private indexExactTargets(
    stmts: AstNode[],
    targets: ReadonlySet<number>,
  ): Map<number, Set<AstNode[]>> {
    const listsByTarget = new Map<number, Set<AstNode[]>>();
    const parents: AstNode[][] = [];
    const visit = (list: AstNode[]) => {
      parents.push(list);
      for (const stmt of list) {
        const address = stmt.addrRange[0];
        if (targets.has(address)) {
          let lists = listsByTarget.get(address);
          if (!lists) listsByTarget.set(address, lists = new Set());
          for (const parent of parents) lists.add(parent);
        }
        for (const child of childStatementLists(stmt)) visit(child);
      }
      parents.pop();
    };
    visit(stmts);
    return listsByTarget;
  }

  private insertLabel(
    stmts: AstNode[],
    target: number,
    placed: Set<string>,
    exactLists: ReadonlySet<AstNode[]> | undefined,
    landing = target,
  ): boolean {
    const name = labelNameForAddr(target);
    if (placed.has(name) || stmts.some((s) => this.isLabel(s, name))) {
      placed.add(name);
      return true;
    }

    const exactIdx = stmts.findIndex((stmt) => stmt.addrRange[0] === landing);
    if (exactIdx >= 0) {
      this.insertAt(stmts, exactIdx, target, name);
      placed.add(name);
      return true;
    }

    // Moved shared tails can sit outside their enclosing node's physical span.
    // Prefer an exact descendant over a gap at a higher address in this list.
    if (exactLists?.has(stmts)) {
      for (const stmt of stmts) {
        for (const child of childStatementLists(stmt)) {
          if (
            exactLists.has(child) &&
            this.insertLabel(child, target, placed, exactLists, landing)
          ) return true;
        }
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (!this.rangeContains(stmt, target)) continue;
      // Recurse into whichever child list's address span covers the target,
      // even when no direct child starts exactly at it: a folded instruction
      // (e.g. an `adrp`/`add` pair consumed into a store operand) can leave the
      // target address in a gap between statements. The recursive call's
      // fallback then places the label before the first later statement.
      for (const child of childStatementLists(stmt)) {
        if (this.listSpansTarget(child, target)) {
          if (this.insertLabel(child, target, placed, exactLists)) return true;
        }
      }
      this.insertAt(stmts, i, target, name);
      placed.add(name);
      return true;
    }

    // The target sits in an address gap. Statement lists are not strictly
    // address-ordered: tail duplication (inlined return regions) copies
    // higher-addressed statements in front of lower-addressed ones, so the
    // first statement past the target may be such a copy. The label belongs
    // before the nearest later address instead.
    let nextIdx = -1;
    for (let i = 0; i < stmts.length; i++) {
      const addr = stmts[i].addrRange[0];
      if (
        addr > target && (nextIdx < 0 || addr < stmts[nextIdx].addrRange[0])
      ) {
        nextIdx = i;
      }
    }
    this.insertAt(stmts, nextIdx >= 0 ? nextIdx : stmts.length, target, name);
    placed.add(name);
    return true;
  }

  private insertAt(
    stmts: AstNode[],
    idx: number,
    target: number,
    name: string,
  ): void {
    const prev = stmts[idx - 1];
    if (prev && this.isLabel(prev, name)) return;
    stmts.splice(idx, 0, new LabelNode([target, target], name));
  }

  private rangeContains(node: AstNode, target: number): boolean {
    // addrRange[1] is the exclusive end (start of the next instruction),
    // except for zero-length ranges.
    if (node.addrRange[0] === node.addrRange[1]) {
      return node.addrRange[0] === target;
    }
    return node.addrRange[0] <= target && target < node.addrRange[1];
  }

  /**
   * True when `target` falls within the combined address span of a child
   * statement list — the label belongs somewhere inside it even if no single
   * statement starts at (or textually spans) the target address.
   */
  private listSpansTarget(stmts: AstNode[], target: number): boolean {
    if (stmts.length === 0) return false;
    let lo = Infinity;
    let hi = -Infinity;
    for (const stmt of stmts) {
      lo = Math.min(lo, stmt.addrRange[0]);
      hi = Math.max(hi, stmt.addrRange[1], stmt.addrRange[0] + 1);
    }
    return target >= lo && target < hi;
  }

  private isLabel(node: AstNode, name: string): boolean {
    return node.kind === AstKind.Label && (node as LabelNode).name === name;
  }

  private removeFallthroughGotos(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      for (const child of childStatementLists(stmt)) {
        this.removeFallthroughGotos(child);
      }

      const next = stmts[i + 1];
      if (
        stmt.kind === AstKind.Goto &&
        next &&
        this.isLabel(next, (stmt as GotoNode).label)
      ) {
        stmts.splice(i, 1);
        i--;
        continue;
      }

      if (!this.isNoOpConditionalGoto(stmt, next)) continue;
      dropRedundantGuard(stmts, i);
      i--;
    }
  }

  private isNoOpConditionalGoto(stmt: AstNode, next: AstNode | undefined) {
    if (stmt.kind !== AstKind.If || !next) return false;
    const ifNode = stmt as IfNode;
    if (ifNode.elseBlock || ifNode.thenBlock.statements.length !== 1) {
      return false;
    }
    const onlyStmt = ifNode.thenBlock.statements[0];
    return onlyStmt.kind === AstKind.Goto &&
      this.isLabel(next, (onlyStmt as GotoNode).label);
  }
}
