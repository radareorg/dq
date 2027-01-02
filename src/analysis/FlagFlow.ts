import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRInstruction,
} from "../ir/IR.ts";
import { preservesConditionFlags } from "./ConditionRecovery.ts";

type Definitions = Map<string, IRInstruction>;

/** A flag reaches a block only if every incoming path names the same
 * instruction. The function entry always has an unknown external input. */
export function reachingFlags(
  blocks: readonly IRBasicBlock[],
  entry: number,
  arch: ArchModel,
  consumed: ReadonlySet<number>,
): ReadonlyMap<IRInstruction, IRInstruction> {
  const sources = new Map<IRInstruction, IRInstruction>();
  const root = blocks.find((b) => b.addr === entry);
  if (
    !root ||
    !blocks.some((b) => b.instructions.some((i) => i.opex?.flags_read?.length))
  ) return sources;
  const members = new Set(blocks);
  const exits = new Map<IRBasicBlock, Definitions>();

  function incoming(block: IRBasicBlock): Definitions {
    if (block === root) return new Map();
    let common: Definitions | undefined;
    for (const pred of block.predecessors) {
      if (!members.has(pred) || !pred.successors.has(block)) return new Map();
      const state = exits.get(pred);
      if (!state) continue; // An unvisited back edge contributes on the next iteration.
      if (!common) common = new Map(state);
      else {
        for (const [flag, source] of common) {
          if (state.get(flag) !== source) common.delete(flag);
        }
      }
    }
    return common ?? new Map();
  }

  function transfer(state: Definitions, inst: IRInstruction) {
    if (
      consumed.has(inst.addr) || inst.unlifted?.length || inst.delaySlots ||
      inst.isCall() ||
      inst.isReturn() || inst.foldedInto !== undefined ||
      inst.sourceStatement !== undefined || instructionHasStateBarrier(inst) ||
      inst.opex?.packet || inst.opex?.simt
    ) {
      state.clear();
      return;
    }
    const writes = inst.opex?.flags_write, invalid = inst.opex?.flags_undefined;
    if (!writes?.length && !invalid?.length) {
      if (!inst.isJump() && !preservesConditionFlags(inst, arch)) state.clear();
      return;
    }
    for (const flag of writes ?? []) {
      // A predicated producer may keep its old value.
      if (inst.condCode && inst.condCode !== "al") state.delete(flag);
      else state.set(flag, inst);
    }
    for (const flag of invalid ?? []) state.delete(flag);
  }

  const pending = new Set([root]);
  for (const block of pending) {
    pending.delete(block);
    const out = incoming(block);
    for (const inst of block.instructions) transfer(out, inst);
    const previous = exits.get(block);
    if (
      previous?.size === out.size &&
      [...out].every(([flag, source]) => previous.get(flag) === source)
    ) continue;
    exits.set(block, out);
    for (const next of block.successors) {
      if (members.has(next)) pending.add(next);
    }
  }

  // Read before writing, including for instructions such as ADC. Never
  // compose a comparison from two different flag-producing instructions.
  for (const block of exits.keys()) {
    const state = incoming(block);
    for (const inst of block.instructions) {
      const reads = inst.opex?.flags_read;
      if (
        reads?.length && !consumed.has(inst.addr) &&
        !inst.unlifted?.length && !inst.delaySlots &&
        !instructionHasStateBarrier(inst) &&
        inst.sourceStatement === undefined && inst.foldedInto === undefined
      ) {
        const first = state.get(reads[0]);
        if (first && reads.every((f) => state.get(f) === first)) {
          sources.set(inst, first);
        }
      }
      transfer(state, inst);
    }
  }
  return sources;
}
