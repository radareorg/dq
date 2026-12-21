import { type AstNode, CallExpr } from "../ast/HighLevelAST.ts";
import { containsStateBarrier, machineReads } from "../ast/AstTraversal.ts";
import { type ArchModel, indirectResultRegister } from "../arch/ArchUtils.ts";
import type { IRInstruction } from "../ir/IR.ts";
import { cScalarBits } from "../types/CTypeParser.ts";

export type Boundary = { inst: IRInstruction; live: Set<string> };
export function callBoundary(
  call: AstNode | undefined,
  calls: ReadonlyMap<number, IRInstruction>,
  arch: ArchModel,
): Boundary | undefined {
  if (
    !(call instanceof CallExpr) || call.callee || call.syscall ||
    call.branchTargets || call.machineClobbers ||
    containsStateBarrier(call)
  ) return;
  const inst = calls.get(call.addrRange[0]);
  if (
    !inst || inst.conditionalCall || !inst.callTarget ||
    inst.sampledCallee ||
    arch.isRegister(inst.callTarget)
  ) return;
  const abi = inst.callStorage;
  const live = new Set([
    ...machineReads(call, arch),
    ...abi?.argumentRegisters ?? arch.getArgumentRegisters(),
    ...call.argumentStorage ?? [],
    ...arch.registerVarargs(inst)?.floating ?? [],
  ]);
  const result = call.typeInfo;
  for (
    const role of [
      abi ? abi.receiverRegister : arch.selfRegisterName(),
      abi ? abi.errorRegister : arch.errorRegisterName(),
      call.swiftError?.storage,
      !result ||
        (!result.isPointer && result.name !== "void" &&
          !cScalarBits(result.name))
        ? indirectResultRegister(arch)
        : undefined,
    ]
  ) if (role) live.add(role);
  return { inst, live };
}

/** Count each machine input once per occurrence, including implicit
 * callee reads. A discarded statement can release its own inputs. */
export function countMachineReads(
  stmts: AstNode[],
  arch: ArchModel,
  observe?: (node: AstNode) => void,
) {
  const counts = new Map<string, number>();
  const adjust = (names: string[], delta: number) => {
    for (const name of names) {
      const n = (counts.get(name) ?? 0) + delta;
      if (n) counts.set(name, n);
      else counts.delete(name);
    }
  };
  adjust(machineReads(stmts, arch, "all", observe), 1);
  return { counts, adjust };
}
