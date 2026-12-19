import type { ArchModel } from "../arch/ArchUtils.ts";
import { isInlineSyscall } from "../arch/Syscalls.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  walkIRExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { sameRegisterRead } from "../ir/Storage.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { checkedRegister } from "./CheckedCallResult.ts";

interface CallTypes {
  getFunctionType?(name: string):
    | {
      ret?: unknown;
      reflowInferredSignature?: boolean;
      args?: { loc?: unknown; type?: unknown }[];
    }
    | null
    | undefined;
}

// The loaded pointer supplies the first argument of a void call.
// The zero edge skips just that call and rejoins its continuation.
function guardedPointerLoad(
  block: IRBasicBlock,
  load: IRInstruction,
  result: string,
  arch: ArchModel,
  r2: CallTypes,
): boolean {
  if (block.successors.size !== 2) return false;
  const test = checkedRegister(block, arch);
  if (!test || test.producer !== load || test.op !== BinaryOperator.Eq) {
    return false;
  }
  const { reg, branch } = test;
  const bits = arch.stackSlotSize() * 8;
  const matches = (slot: unknown) =>
    typeof slot === "string" && arch.sameRegister(slot, reg.name) &&
    arch.registerBitWidth(slot) === bits;
  const effects = instructionExprs(load);
  const value = effects[0];
  if (
    load.opcode !== IROpcode.Assign || reg.size !== bits || !matches(result) ||
    effects.length !== 1 || !(value instanceof AssignExpression) ||
    !(value.dst instanceof RegisterExpression) ||
    !sameRegisterRead(value.dst.register, reg, arch) ||
    !matches(value.dst.register.name) ||
    !(value.src instanceof MemoryExpression) || value.src.integer?.bits !== bits
  ) return false;
  const successors = [...block.successors];
  const join = successors.find((s) => s.addr === branch.jump);
  const fallthrough = successors.find((s) => s.addr === branch.fail);
  if (
    !join || !fallthrough || join === block || fallthrough === block ||
    fallthrough.predecessors.size !== 1 ||
    fallthrough.instructions.length !== 1 ||
    fallthrough.successors.size !== 1 || !fallthrough.successors.has(join) ||
    !join.predecessors.has(fallthrough)
  ) return false;
  const call = fallthrough.instructions[0];
  if (
    !call.isCall() || !call.callTarget || call.addr !== branch.fail ||
    !matches(call.callStorage?.argumentRegisters[0])
  ) return false;
  // The reverse walk checks the call's clobbers and return type at the join.
  const arg = r2.getFunctionType?.(call.callTarget)?.args?.[0];
  return matches(arg?.loc) && !!parseCTypeShape(arg?.type)?.pointerDepth;
}

// A shared epilogue may see an untouched argument on the early exit and
// an undefined result register after a void call on the other path. Walk
// back to the last producer on each path before deciding to omit a result.
export function recoverVoidReturn(
  fn: IRFunction,
  arch: ArchModel,
  r2: CallTypes,
): void {
  const result = fn.returnRegister;
  if (
    fn.returnType || fn.attributes.noreturn || fn.attributes.thunk ||
    fn.callsPreserveRegisters || !result ||
    !arch.isPrimaryReturnRegister(result) ||
    !r2.getFunctionType
  ) return;

  const pending: IRBasicBlock[] = [];
  for (const block of fn.basicBlocks.values()) {
    const last = block.instructions.at(-1);
    if (last?.isReturn()) {
      if (last.sourceReturn || block.successors.size) return;
      pending.push(block);
    } else if (!block.successors.size || last?.tailCall) return;
  }
  const seen = new Set<IRBasicBlock>();
  let voidExit = false;
  const resultRegisters = arch.resultRegisterOverlaps(result);
  const slots = arch.returnValueRegisters();
  if (!slots.length) slots.push(result);
  exits: while (pending.length) {
    const block = pending.pop()!;
    if (seen.has(block)) continue;
    seen.add(block);
    for (let i = block.instructions.length - 1; i >= 0; i--) {
      const inst = block.instructions[i];
      if (inst.isReturn() && i !== block.instructions.length - 1) return;
      if (
        inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        inst.sourceStatement || isInlineSyscall(inst, arch)
      ) return;
      if (inst.isCall()) {
        if (
          !inst.callTarget || inst.conditionalCall || inst.sampledCallee ||
          inst.callSummary?.doesNotReturn ||
          slots.some((slot) => arch.isPreservedByCall(inst, slot)) ||
          inst.preservedRegisters?.some((reg) => resultRegisters.has(reg))
        ) return;
        const type = r2.getFunctionType(inst.callTarget);
        if (type?.ret !== "void" || type.reflowInferredSignature) return;
        voidExit = true;
        continue exits;
      }
      const effects = instructionExprs(inst);
      if (
        !effects.length && !inst.isJump() && !inst.isReturn() &&
        inst.opcode !== IROpcode.Nop
      ) {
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
            if (dst instanceof IRRegister && resultRegisters.has(dst.name)) {
              writesResult = true;
            }
          },
        });
      }
      if (
        writesResult && !guardedPointerLoad(block, inst, result, arch, r2)
      ) return;
    }
    if (block !== fn.entryBlock && !block.predecessors.size) return;
    for (const pred of block.predecessors) pending.push(pred);
  }
  if (voidExit) fn.returnType = new TypeInfo("void", 0);
}
