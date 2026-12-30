import type { FunctionAttributes } from "./FunctionAttributes.ts";
import type { IRFunction } from "../ir/IR.ts";
import type { ThunkTarget } from "./Thunk.ts";
import type { VerifiedCallEffects } from "./CallEffects.ts";

/** Address-bound facts shared by lifting, call recovery and rendering. */
export interface FunctionSummary {
  address: number;
  name: string;
  attributes: FunctionAttributes;
  doesNotReturn: boolean;
  variadic: boolean;
  variadicOnStack?: boolean;
  /** A named callee convention can differ from the default ABI. */
  preservedRegisters?: readonly string[];
  /** A verified single-size malloc or calloc wrapper. */
  allocationWrapper?: boolean;
  /** Result alone, forwarded by an unconditional tail transfer. */
  tailPointerReturn?: string;
  forwardTarget?: ThunkTarget;
  effects?: VerifiedCallEffects;
}

/** Remove only normal continuations; handler entries remain independent roots. */
export function pruneNonReturningCalls(fn: IRFunction): void {
  const roots = [fn.addr, ...fn.exceptionHandlers.map((h) => h.handler)];
  const reachable = (): Set<number> => {
    const seen = new Set<number>(), pending = [...roots];
    while (pending.length) {
      const address = pending.pop()!;
      if (seen.has(address)) continue;
      seen.add(address);
      for (const next of fn.basicBlocks.get(address)?.successors ?? []) {
        pending.push(next.addr);
      }
    }
    return seen;
  };
  let before: Set<number> | undefined;
  for (const bb of fn.basicBlocks.values()) {
    const index = bb.instructions.findIndex((inst) =>
      inst.isCall() && inst.callSummary?.doesNotReturn &&
      !inst.conditionalCall && !inst.unlifted?.length
    );
    if (index < 0) continue;
    before ??= reachable();
    bb.instructions.length = index + 1;
    for (const successor of bb.successors) successor.predecessors.delete(bb);
    bb.successors.clear();
  }
  if (!before) return;
  const after = reachable();
  for (const address of before) {
    const bb = fn.basicBlocks.get(address);
    if (!bb || after.has(address)) continue;
    for (const next of bb.successors) next.predecessors.delete(bb);
    for (const prev of bb.predecessors) prev.successors.delete(bb);
    fn.basicBlocks.delete(address);
    fn.exitBlocks.delete(bb);
  }
}
