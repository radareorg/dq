import type { ArchModel } from "../arch/ArchUtils.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  RegisterExpression,
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

function nonzeroStatus(
  insts: IRInstruction[],
  index: number,
  arch: ArchModel,
): boolean {
  const first = (insts[index].callStorage?.argumentRegisters ??
    arch.getArgumentRegisters())[0];
  if (!first || (arch.registerBitWidth(first) ?? 0) < 32) return false;
  const aliases = arch.registerViews(first);
  for (let i = index - 1; i >= 0; i--) {
    const inst = insts[i];
    if (
      inst.isCall() || inst.isReturn() || inst.isJump() ||
      inst.unlifted?.length ||
      instructionHasStateBarrier(inst) || inst.opcode === IROpcode.Cmov
    ) return false;
    if (!someRegisterWrite(inst, (name) => aliases.has(name))) {
      if (!instructionExprs(inst).length && inst.opcode !== IROpcode.Nop) {
        return false;
      }
      continue;
    }
    const expr = inst.expr;
    if (
      inst.opcode !== IROpcode.Assign || instructionExprs(inst).length !== 1 ||
      !(expr instanceof AssignExpression) ||
      !(expr.dst instanceof RegisterExpression) ||
      !arch.registerWriteDefines(expr.dst.register.name, first) ||
      !(expr.src instanceof ConstantExpression)
    ) return false;
    const value = exactInteger(expr.src.constant.value);
    return value !== undefined && BigInt.asUintN(32, value) !== 0n;
  }
  return false;
}

// GNU error(3) returns for status zero. Keep the shared import summary
// unchanged and only specialize a terminal site with a proved int status.
export function recoverGnuErrorExits(
  fn: IRFunction,
  arch: ArchModel,
  host: Pick<Radare2Interface, "isGnuLibcImport">,
): void {
  if (!host.isGnuLibcImport || fn.exceptionHandlers.length) return;
  let exits = 0, fatal = 0;
  for (const block of fn.basicBlocks.values()) {
    if (block.successors.size) continue;
    exits++;
    const insts = block.instructions;
    let index = insts.length - 1;
    while (
      index >= 0 && insts[index].opType === "nop" &&
      !insts[index].unlifted?.length && !instructionExprs(insts[index]).length
    ) index--;
    const call = insts[index], summary = call?.callSummary;
    if (
      !summary || !/^sym\.imp\.error(?:_at_line)?$/.test(summary.name) ||
      !call.isCall() || call.opType !== "call" ||
      call.jump !== summary.address ||
      call.callTargetAddr !== call.jump || call.conditionalCall ||
      call.sampledCallee ||
      call.unlifted?.length || call.delaySlots ||
      !nonzeroStatus(insts, index, arch) ||
      !host.isGnuLibcImport(call.jump, summary.name.slice(8))
    ) continue;
    call.callSummary = { ...summary, doesNotReturn: true };
    fatal++;
  }
  if (fatal && fatal === exits && !fn.exitBlocks.size && !fn.returnType) {
    fn.attributes = { ...fn.attributes, noreturn: true };
    fn.returnType = new TypeInfo("void", 0);
  }
}
