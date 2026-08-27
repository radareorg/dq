import {
  AstKind,
  AstNode,
  BlockNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  LoopNode,
  SwitchCase,
  SwitchNode,
  TryNode,
} from "../ast/HighLevelAST.ts";

/**
 * Materializes labels for unresolved intra-function jumps.
 */
export class GotoLabeler {
  labelGotos(root: BlockNode): void {
    const targets = this.collectGotoTargets(root.statements);
    const placed = new Set<string>();
    for (const target of Array.from(targets).sort((a, b) => a - b)) {
      this.insertLabel(root.statements, target, placed);
    }
    this.removeFallthroughGotos(root.statements);
  }

  private collectGotoTargets(stmts: AstNode[]): Set<number> {
    const targets = new Set<number>();
    const visit = (node: AstNode | undefined) => {
      if (!node) return;
      if (node.kind === AstKind.Goto) {
        targets.add((node as GotoNode).target);
        return;
      }
      for (const child of this.childStatementLists(node)) {
        for (const stmt of child) visit(stmt);
      }
    };
    for (const stmt of stmts) visit(stmt);
    return targets;
  }

  private insertLabel(
    stmts: AstNode[],
    target: number,
    placed: Set<string>,
  ): boolean {
    const name = labelNameForAddr(target);
    if (placed.has(name) || stmts.some((s) => this.isLabel(s, name))) {
      placed.add(name);
      return true;
    }

    const exactIdx = stmts.findIndex((stmt) => stmt.addrRange[0] === target);
    if (exactIdx >= 0) {
      this.insertAt(stmts, exactIdx, target, name);
      placed.add(name);
      return true;
    }

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (!this.rangeContains(stmt, target)) continue;
      // Recurse into whichever child list's address span covers the target,
      // even when no direct child starts exactly at it: a folded instruction
      // (e.g. an `adrp`/`add` pair consumed into a store operand) can leave the
      // target address in a gap between statements. The recursive call's
      // fallback then places the label before the first later statement.
      for (const child of this.childStatementLists(stmt)) {
        if (this.listSpansTarget(child, target)) {
          if (this.insertLabel(child, target, placed)) return true;
        }
      }
      this.insertAt(stmts, i, target, name);
      placed.add(name);
      return true;
    }

    const nextIdx = stmts.findIndex((stmt) => stmt.addrRange[0] > target);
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
      for (const child of this.childStatementLists(stmt)) {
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
      stmts.splice(i, 1);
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
