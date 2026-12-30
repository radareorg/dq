import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ExprNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { containsCall, localFacts, machineReads } from "../ast/AstTraversal.ts";
import { negateExpression } from "../ast/Condition.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// if (a) { setup; if (b) goto done; } work; done:
// A comparison materialized in scratch registers can join the first
// predicate when both paths overwrite the scratch values before use.
export function recoverGuardedSkips(stmts: AstNode[], arch: ArchModel) {
  const facts = localFacts(stmts);
  for (let i = 0; i < stmts.length; i++) {
    const outer = stmts[i];
    if (
      !(outer instanceof IfNode) || outer.elseBlock ||
      !(outer.condition instanceof ExprNode)
    ) continue;
    const arm = outer.thenBlock.statements, inner = arm.at(-1);
    if (
      !(inner instanceof IfNode) || inner.elseBlock ||
      inner.thenBlock.statements.length !== 1 ||
      !(inner.condition instanceof BinaryExpr) || inner.condition.floating ||
      inner.condition.floatCompareBits ||
      !["==", "!="].includes(inner.condition.op)
    ) continue;
    const jump = inner.thenBlock.statements[0];
    if (
      !(jump instanceof GotoNode) ||
      jump.label !== labelNameForAddr(jump.target)
    ) continue;
    const end = stmts.findIndex((s, j) =>
      j > i && s instanceof LabelNode && s.name === jump.label
    );
    if (end <= i + 1) continue;
    const work = stmts.slice(i + 1, end);
    if (!work.every((n) => n instanceof AssignmentNode)) continue;
    const test = inner.condition, setup = arm.slice(0, -1);
    if (
      setup.length > 2 || !(test.left instanceof VarRefExpr) ||
      !(test.right instanceof VarRefExpr)
    ) continue;
    if (arch.sameRegister(test.left.name, test.right.name)) continue;
    const liveAfter = (reg: string, path: AstNode[]) => {
      for (const stmt of path) {
        if (
          !(stmt instanceof AssignmentNode) || containsCall(stmt) ||
          machineReads(stmt, arch).some((n) => arch.sameRegister(n, reg))
        ) return true;
        if (
          !stmt.indirectStore && stmt.target instanceof VarRefExpr &&
          arch.registerWriteDefines(stmt.target.name, reg)
        ) return false;
      }
      return true;
    };
    const next = stmts.slice(end + 1);
    const sources = new Map<string, ExprNode>();
    for (const set of setup) {
      if (
        !(set instanceof AssignmentNode) || set.indirectStore ||
        !(set.target instanceof VarRefExpr)
      ) break;
      const dst = set.target.name, v = set.value;
      if (
        facts.addressTaken.has(dst) || !arch.isRegister(dst) ||
        arch.isStackBase(dst) || arch.canonicalRegister(dst) !== dst ||
        dst !== test.left.name && dst !== test.right.name ||
        liveAfter(dst, next) || liveAfter(dst, [...work, ...next])
      ) break;
      const bits = arch.registerBitWidth(dst);
      if (bits > 32) break;
      if (
        v instanceof ConstExpr && typeof v.value === "number" &&
        Number.isSafeInteger(v.value) && v.value >= 0 &&
        v.value < 2 ** (bits - 1)
      ) {
        sources.set(dst, v);
      } else if (
        v instanceof BinaryExpr && v.op === "&" &&
        v.left instanceof ConstExpr && v.left.value === 2 ** bits - 1 &&
        v.right instanceof VarRefExpr &&
        facts.declarations.has(v.right.name) &&
        !arch.isRegister(v.right.name) &&
        !facts.addressTaken.has(v.right.name) &&
        !facts.declarations.get(v.right.name)!.typeInfo.name.includes(
          "volatile",
        )
      ) {
        sources.set(dst, v);
      } else break;
    }
    if (sources.size !== setup.length) continue;
    const second = new BinaryExpr(
      test.addrRange,
      test.op,
      sources.get(test.left.name) ?? test.left,
      sources.get(test.right.name) ?? test.right,
    );
    second.integer = test.integer;
    const condition = new BinaryExpr(
      outer.addrRange,
      BinaryOperator.LogOr,
      negateExpression(outer.condition),
      negateExpression(second),
    );
    stmts.splice(
      i,
      end - i,
      new IfNode(
        [outer.addrRange[0], jump.target],
        condition,
        new BlockNode([work[0].addrRange[0], jump.target], work),
      ),
    );
  }
}
