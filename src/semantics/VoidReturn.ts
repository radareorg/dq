import type { ArchModel } from "../arch/ArchUtils.ts";
import { isInlineSyscall } from "../arch/Syscalls.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  walkIRExpression,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

// A shared epilogue may see an untouched argument on the early exit and
// an undefined result register after a void call on the other path. Walk
// back to the last producer on each path before deciding to omit a result.
export function recoverVoidReturn(
  fn: IRFunction,
  arch: ArchModel,
  r2: Pick<Radare2Interface, "getFunctionType">,
): void {
  const result = fn.returnRegister;
  if (
    fn.returnType || fn.attributes.noreturn || fn.attributes.thunk ||
    fn.callsPreserveRegisters || !result || !/^(?:x0|rax)$/.test(result) ||
    !r2.getFunctionType
  ) return;

  const pending: IRBasicBlock[] = [];
  for (const block of fn.basicBlocks.values()) {
    const last = block.instructions.at(-1);
    if (last?.isReturn()) {
      if (last.sourceReturn || last.mnemonic !== "ret") return;
      pending.push(block);
    } else if (!block.successors.size || last?.tailCall) return;
  }
  const seen = new Set<IRBasicBlock>();
  let voidExit = false;
  const resultRegisters = arch.overlappingRegisters(result);
  for (
    const fp of arch.overlappingRegisters(
      arch.returnStorageForType("double") ?? result,
    )
  ) {
    resultRegisters.add(fp);
  }
  exits: while (pending.length) {
    const block = pending.pop()!;
    if (seen.has(block)) continue;
    seen.add(block);
    for (let i = block.instructions.length - 1; i >= 0; i--) {
      const inst = block.instructions[i];
      if (inst.isReturn()) {
        if (i !== block.instructions.length - 1) return;
        continue;
      }
      if (inst.isCall()) {
        if (
          !inst.callTarget || inst.conditionalCall || inst.sampledCallee ||
          inst.callSummary?.doesNotReturn ||
          arch.isPreservedByCall(inst, result)
        ) return;
        const type = r2.getFunctionType(inst.callTarget);
        if (type?.ret !== "void" || type.reflowInferredSignature) return;
        voidExit = true;
        continue exits;
      }
      if (
        inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        inst.sourceStatement || isInlineSyscall(inst, arch)
      ) return;
      const effects = instructionExprs(inst);
      if (!effects.length && !inst.isJump() && inst.opcode !== IROpcode.Nop) {
        return;
      }
      let writesResult = false;
      for (const effect of effects) {
        walkIRExpression(effect, {
          visitExpression(expr) {
            if (!(expr instanceof AssignExpression)) return;
            const dst = expr.dst instanceof RegisterExpression
              ? expr.dst.register
              : expr.dst;
            if (
              dst instanceof IRRegister &&
              (resultRegisters.has(dst.name) ||
                /^(?:[bhsdqv]0|[xyz]mm0|st0)$/.test(dst.name))
            ) writesResult = true;
          },
        });
      }
      if (writesResult) return;
    }
    if (block !== fn.entryBlock && !block.predecessors.size) return;
    for (const pred of block.predecessors) pending.push(pred);
  }
  if (voidExit) fn.returnType = new TypeInfo("void", 0);
}
