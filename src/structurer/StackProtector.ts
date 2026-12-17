import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ExprStmtNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { countAst, someAst } from "../ast/AstTraversal.ts";

function variable(node: AstNode): string | undefined {
  return node instanceof VarRefExpr ? node.name : undefined;
}

// A GOT load of the guard address followed by the actual guard read.
function guardRegister(stmts: AstNode[], index: number): string | undefined {
  const first = stmts[index], second = stmts[index + 1];
  if (
    !(first instanceof AssignmentNode && second instanceof AssignmentNode &&
      first.value instanceof MemExpr && second.value instanceof MemExpr) ||
    first.value.hardwareRegister || second.value.hardwareRegister ||
    variable(first.value.expr) !== "reloc.__stack_chk_guard"
  ) return;
  const reg = variable(first.target);
  if (
    reg && variable(second.target) === reg &&
    variable(second.value.expr) === reg
  ) return reg;
}

/** Fold a complete compiler stack protector only in the simplified source view. */
export function foldStackProtector(stmts: AstNode[], arch: ArchModel): void {
  const at = stmts.length - 5;
  if (at < 4) return;
  const restore = stmts[at], branch = stmts[at + 3], failure = stmts[at + 4];
  if (
    !(failure instanceof ExprStmtNode && failure.expr instanceof CallExpr &&
      failure.expr.func === "__stack_chk_fail" && !failure.expr.callee &&
      !failure.expr.args.length &&
      branch instanceof IfNode && !branch.elseBlock &&
      branch.condition instanceof BinaryExpr &&
      branch.condition.op === "==" &&
      branch.thenBlock.statements.at(-1) instanceof ReturnNode &&
      restore instanceof AssignmentNode)
  ) return;
  const guard = guardRegister(stmts, at + 1),
    saved = variable(restore.target),
    slot = variable(restore.value);
  if (
    !guard || !saved || !slot || !arch.isRegister(guard) ||
    !arch.isRegister(saved) ||
    arch.sameRegister(guard, saved) ||
    variable(branch.condition.left) !== guard ||
    variable(branch.condition.right) !== saved ||
    !stmts.some((s) =>
      s instanceof VariableDeclNode && s.name === slot && !s.initializer
    ) ||
    countAst(stmts, (n) => variable(n) === slot) !== 2 ||
    someAst(branch.thenBlock, (n) =>
      n instanceof VarRefExpr &&
      (arch.sameRegister(n.name, guard) || arch.sameRegister(n.name, saved)))
  ) return;
  for (let i = 0; i + 3 < at; i++) {
    const reg = guardRegister(stmts, i);
    if (!reg || !arch.isRegister(reg)) continue;
    const save = stmts[i + 2], overwrite = stmts[i + 3];
    if (
      !(save instanceof AssignmentNode) || variable(save.target) !== slot ||
      variable(save.value) !== reg || !(overwrite instanceof AssignmentNode) ||
      !(overwrite.target instanceof VarRefExpr) ||
      !arch.sameRegister(overwrite.target.name, reg) ||
      someAst(
        overwrite.value,
        (n) => n instanceof VarRefExpr && arch.sameRegister(n.name, reg),
      )
    ) return;
    stmts.splice(at, 5, ...branch.thenBlock.statements);
    stmts.splice(i, 3);
    return;
  }
}
