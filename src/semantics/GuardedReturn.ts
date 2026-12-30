import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  BlockNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst, variableWrite } from "../ast/AstTraversal.ts";
import {
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  IROpcode,
  someRegisterRead,
  someRegisterWrite,
} from "../ir/IR.ts";

/** An entry guard may jump straight to the epilogue without producing
 * a result. Keep the assigned path intact and expose the missing value
 * only on the bypass. The incoming register may contain arbitrary bits. */
export function exposeGuardedReturn(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
  storage?: string,
): void {
  const body = fn.body.statements;
  const ret = body.at(-1), guard = body.at(-2);
  if (
    !storage || !(ret instanceof ReturnNode) ||
    !(ret.expr instanceof VarRefExpr) ||
    !arch.sameRegister(ret.expr.name, storage) || !(guard instanceof IfNode) ||
    guard.elseBlock || fn.signature.returnType.name === "void" ||
    arch.argumentIndex(storage) >= 0
  ) return;
  const matches = (name: string) => arch.sameRegister(name, storage);
  if (
    fn.signature.parameters.some((p) =>
      typeof p.storage === "string" && matches(p.storage)
    )
  ) return;
  const name = ret.expr.name;
  const prefix = body.slice(0, -2);
  if (
    !prefix.some((s) =>
      s instanceof VariableDeclNode && s.name === name && !s.initializer
    ) ||
    !prefix.every((s) => s instanceof VariableDeclNode) ||
    someAst(
      [...prefix, guard.condition],
      (n) => n instanceof VarRefExpr && matches(n.name),
    ) ||
    !someAst(guard.thenBlock, (n) => variableWrite(n)?.name === name)
  ) return;

  const entry = ir.basicBlocks.get(ir.addr);
  const branch = entry?.instructions.at(-1);
  if (
    !entry || entry.predecessors.size || entry.successors.size !== 2 ||
    branch?.opcode !== IROpcode.CJmp || branch.jump === undefined ||
    branch.fail !== branch.endAddr || guard.addrRange[0] !== branch.addr
  ) return;
  const exit = ir.basicBlocks.get(branch.jump);
  const last = exit?.instructions.at(-1);
  if (
    !exit || !entry.successors.has(exit) || exit.successors.size ||
    last?.opcode !== IROpcode.Ret || last.addr !== ret.addrRange[0]
  ) return;
  for (const inst of [...entry.instructions, ...exit.instructions]) {
    if (
      inst.isCall() || inst.delaySlots || inst.unlifted?.length ||
      instructionHasStateBarrier(inst) || someRegisterWrite(inst, matches) ||
      instructionExprs(inst).some((e) =>
        someRegisterRead(e, (r) => matches(r.name))
      ) ||
      (inst.opcode === IROpcode.Invalid &&
        !/^(?:push|pop)$/.test(inst.mnemonic ?? ""))
    ) return;
  }
  const missing = new ReturnNode(ret.addrRange);
  missing.markUnknownValue();
  guard.elseBlock = new BlockNode(ret.addrRange, [missing]);
}
