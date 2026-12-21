import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  localFacts,
  statementLists,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  CallExpr,
  CastExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  MemberAccessExpr,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";

export interface OutputResidue {
  /** Machine registers and flags read without a definition or parameter. */
  machineState: Set<string>;
  /** Sites that assign to a computed value instead of storage. */
  invalidStores: Set<number>;
  /** Jumps back to a branch whose condition nothing can change. */
  stuckBranches: Set<number>;
}

function isStorage(target: ExprNode): boolean {
  if (target instanceof CastExpr) return isStorage(target.expr);
  return target instanceof VarRefExpr || target instanceof MemExpr ||
    target instanceof MemberAccessExpr || target instanceof ArrayAccessExpr ||
    target instanceof UnaryExpr && String(target.op) === "*";
}

/** Only locals can keep a branch stuck. Memory and calls may change. */
function isFixedCondition(condition: AstNode): boolean {
  let fixed = true;
  walkAst(condition, (node) => {
    if (
      node instanceof CallExpr || node instanceof MemExpr ||
      node instanceof MemberAccessExpr || node instanceof ArrayAccessExpr ||
      node instanceof UnaryExpr && String(node.op) === "*"
    ) fixed = false;
  });
  return fixed;
}

function jumpsStraightTo(node: AstNode | undefined, label: string): boolean {
  if (node?.kind === AstKind.Block) {
    return jumpsStraightTo(statementLists(node)[0]?.[0], label);
  }
  return node instanceof GotoNode && node.label === label;
}

/**
 * Last look at the tree before rendering. Each finding is a construct that no
 * correct recovery leaves behind, so the reader must learn about it.
 */
export function outputResidue(
  fn: FunctionNode,
  arch: ArchModel,
): OutputResidue {
  const { declarations, assigned } = localFacts(fn.body);
  const bound = new Set(fn.signature.parameters.map((p) => p.name));
  const machineState = new Set<string>();
  for (const { name } of variableReads(fn.body)) {
    if (bound.has(name) || declarations.has(name)) continue;
    if (assigned.has(name)) continue;
    if (arch.isFlagRegister(name) || arch.isRegister(name)) {
      machineState.add(name);
    }
  }
  const invalidStores = new Set<number>();
  const stuckBranches = new Set<number>();
  walkAst(fn.body, (node) => {
    if (node instanceof AssignmentNode && !isStorage(node.target)) {
      invalidStores.add(node.addrRange[0]);
    }
  });
  for (const list of statementLists(fn.body)) {
    list.forEach((stmt, i) => {
      const next = list[i + 1];
      if (
        stmt instanceof LabelNode && next instanceof IfNode &&
        (jumpsStraightTo(next.thenBlock, stmt.name) ||
          jumpsStraightTo(next.elseBlock, stmt.name)) &&
        isFixedCondition(next.condition)
      ) stuckBranches.add(next.addrRange[0]);
    });
  }
  return { machineState, invalidStores, stuckBranches };
}
