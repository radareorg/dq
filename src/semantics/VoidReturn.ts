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
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  walkIRExpression,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

// In an optimized null check, the load into x0 sets up the argument to a
// void call. The zero edge skips just that call and rejoins its continuation.
function guardedPointerLoad(
  block: IRBasicBlock,
  index: number,
  r2: Pick<Radare2Interface, "getFunctionType">,
): boolean {
  if (index !== block.instructions.length - 2 || block.successors.size !== 2) {
    return false;
  }
  const [load, branch] = block.instructions.slice(index);
  const arg = branch.operands[0];
  const effects = instructionExprs(load);
  const value = effects[0];
  if (
    branch.opcode !== IROpcode.CJmp || branch.mnemonic !== "cbz" ||
    !(arg instanceof IRRegister) || arg.name !== "x0" ||
    effects.length !== 1 || !(value instanceof AssignExpression) ||
    !(value.dst instanceof RegisterExpression) ||
    value.dst.register.name !== arg.name ||
    !(value.src instanceof MemoryExpression) || value.src.integer?.bits !== 64
  ) return false;
  const successors = [...block.successors];
  const join = successors.find((s) => s.addr === branch.jump);
  const fallthrough = successors.find((s) => s.addr === branch.fail);
  if (
    !join || !fallthrough || fallthrough === join ||
    fallthrough.instructions.length !== 1 ||
    fallthrough.successors.size !== 1 || !fallthrough.successors.has(join)
  ) return false;
  const call = fallthrough.instructions[0];
  if (
    !call.isCall() || !call.callTarget ||
    call.callStorage?.argumentRegisters[0] !== arg.name
  ) return false;
  // The main walk also checks the call's clobbers and return type.
  const type = r2.getFunctionType?.(call.callTarget);
  return type?.ret === "void" && !type.reflowInferredSignature &&
    type.args?.[0]?.loc === arg.name && /\*/.test(type.args[0].type);
}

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
      if (
        writesResult && !(result === "x0" && guardedPointerLoad(block, i, r2))
      ) return;
    }
    if (block !== fn.entryBlock && !block.predecessors.size) return;
    for (const pred of block.predecessors) pending.push(pred);
  }
  if (voidExit) fn.returnType = new TypeInfo("void", 0);
}
