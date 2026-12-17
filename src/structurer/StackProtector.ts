import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { countAst, someAst, variableReadNames } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  type IRExpression,
  type IRInstruction,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";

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

export function tlsGuard(expr: IRExpression) {
  if (!(expr instanceof MemoryExpression)) return false;
  const m = expr.memref;
  return m.base?.name === "fs" && m.offset === 0x28 && !m.index &&
    !m.hardwareRegister && expr.integer?.bits === 64;
}

// A branch can follow the save before the scratch register is reused.
// In that case require a fresh definition in the same basic block as
// each read. A write in a sibling arm cannot justify removing the load.
function readsSavedGuard(
  body: AstNode[],
  reg: string,
  arch: ArchModel,
  blocks: ReadonlyMap<number, number>,
): boolean {
  let definedIn: number | undefined;
  for (const stmt of body) {
    const block = blocks.get(stmt.addrRange[0]);
    if (definedIn === undefined || definedIn !== block) {
      const reads = variableReadNames(
        stmt instanceof IfNode ? stmt.condition : stmt,
      );
      if ([...reads].some((name) => arch.sameRegister(name, reg))) return true;
    }
    if (stmt instanceof IfNode) {
      if (
        readsSavedGuard(stmt.thenBlock.statements, reg, arch, blocks) ||
        stmt.elseBlock &&
          readsSavedGuard(stmt.elseBlock.statements, reg, arch, blocks)
      ) return true;
      definedIn = undefined;
    } else if (
      stmt instanceof AssignmentNode &&
      arch.registerWriteDefines(variable(stmt.target), reg)
    ) {
      definedIn = block;
    }
  }
  return false;
}

// GCC's x86-64 epilogue may leave only "if (zf)" in the tree. Prove that
// the flag came from subtracting the same TLS guard before removing it.
function foldTlsProtector(
  stmts: AstNode[],
  arch: ArchModel,
  insts: IRInstruction[],
) {
  const [restore, branch, failure] = stmts.slice(-3);
  if (
    !(restore instanceof AssignmentNode && branch instanceof IfNode &&
      variable(branch.condition) === "zf" && !branch.elseBlock &&
      failure instanceof ExprStmtNode && failure.expr instanceof CallExpr &&
      failure.expr.func === "__stack_chk_fail" && !failure.expr.callee &&
      !failure.expr.args.length)
  ) return;
  const reg = variable(restore.target), slot = variable(restore.value);
  const [result, ret] = branch.thenBlock.statements;
  if (
    reg !== "rax" || !slot ||
    !stmts.some((s) =>
      s instanceof VariableDeclNode && s.name === slot && !s.initializer
    ) ||
    countAst(stmts, (n) => variable(n) === slot) !== 2 ||
    branch.thenBlock.statements.length !== 2 ||
    !(result instanceof AssignmentNode && variable(result.target) === reg &&
      ret instanceof ReturnNode && ret.expr && variable(ret.expr) === reg) ||
    someAst(
      result.value,
      (n) => n instanceof VarRefExpr && arch.sameRegister(n.name, reg),
    )
  ) return;
  const sub = insts.find((i) => i.addr === restore.addrRange[1]);
  const jump = insts.find((i) => i.addr === branch.addrRange[0]);
  if (
    !sub || sub.mnemonic !== "sub" || sub.endAddr !== jump?.addr ||
    jump.mnemonic !== "jne" || jump.jump !== failure.addrRange[0] ||
    !(sub.expr instanceof AssignExpression &&
      sub.expr.dst instanceof RegisterExpression &&
      sub.expr.dst.register.name === reg &&
      sub.expr.src instanceof BinaryOpExpression && sub.expr.src.op === "-" &&
      sub.expr.src.left instanceof RegisterExpression &&
      sub.expr.src.left.register.name === reg &&
      tlsGuard(sub.expr.src.right))
  ) return;
  for (let i = 0; i + 2 < stmts.length - 3; i++) {
    const [load, save, clear] = stmts.slice(i, i + 3);
    if (!(save instanceof AssignmentNode) || variable(save.target) !== slot) {
      continue;
    }
    const read = insts.find((inst) => inst.addr === load.addrRange[0]);
    if (
      !(load instanceof AssignmentNode && variable(load.target) === reg &&
        load.value instanceof MemExpr && variable(save.value) === reg &&
        clear instanceof AssignmentNode && variable(clear.target) === reg &&
        clear.value instanceof ConstExpr && clear.value.value === 0 &&
        read?.mnemonic === "mov" && read.expr instanceof AssignExpression &&
        tlsGuard(read.expr.src))
    ) return;
    stmts.splice(-3, 3, result, ret);
    stmts.splice(i, 2);
    return;
  }
}

/** Fold a complete compiler stack protector only in the simplified source view. */
export function foldStackProtector(
  stmts: AstNode[],
  arch: ArchModel,
  insts: IRInstruction[] = [],
  blocks: ReadonlyMap<number, number> = new Map(),
): void {
  foldTlsProtector(stmts, arch, insts);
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
    someAst(stmts, (n) =>
      n instanceof GotoNode &&
      n.target > restore.addrRange[0] && n.target <= failure.addrRange[0]) ||
    someAst(branch.thenBlock, (n) =>
      n instanceof VarRefExpr &&
      (arch.sameRegister(n.name, guard) || arch.sameRegister(n.name, saved)))
  ) return;
  for (let i = 0; i + 3 <= at; i++) {
    const reg = guardRegister(stmts, i);
    if (!reg || !arch.isRegister(reg)) continue;
    const save = stmts[i + 2], overwrite = stmts[i + 3];
    if (
      !(save instanceof AssignmentNode) || variable(save.target) !== slot ||
      variable(save.value) !== reg
    ) return;
    const killed = overwrite instanceof AssignmentNode &&
      arch.registerWriteDefines(variable(overwrite.target), reg) &&
      !someAst(
        overwrite.value,
        (n) => n instanceof VarRefExpr && arch.sameRegister(n.name, reg),
      );
    if (
      !killed && (readsSavedGuard(stmts.slice(i + 3, at), reg, arch, blocks) ||
        someAst(
          branch.thenBlock,
          (n) => n instanceof VarRefExpr && arch.sameRegister(n.name, reg),
        ))
    ) return;
    stmts.splice(at, 5, ...branch.thenBlock.statements);
    stmts.splice(i, 3);
    return;
  }
}
