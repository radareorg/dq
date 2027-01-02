import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRExpression,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  operandRegisterWrite,
  RegisterExpression,
  someExpressionRegisterWrite,
} from "../ir/IR.ts";

/** An entry assumption is usable only if every path preserves its storage.
 * Intersect at joins, including backedges to the function entry. Never
 * rewrite during the solve, since a later predecessor can remove a fact. */
export function visitEntryReads(
  fn: IRFunction,
  arch: ArchModel,
  names: Iterable<string>,
  visit?: (
    expr: IRExpression,
    live: ReadonlySet<string>,
    inst: IRInstruction,
    flag: boolean,
  ) => void,
  trackCopies = false,
) {
  const inputs = new Map<IRBasicBlock, Set<string>>();
  // With no rewriting visitor, snapshot the live inputs before each instruction.
  const liveAt = new Map<number, ReadonlySet<string>>();
  const entry = fn.basicBlocks.get(fn.addr);
  if (!entry) return liveAt;
  const initial = new Set(names);
  if (!initial.size) return liveAt;
  inputs.set(entry, initial);
  function transfer(block: IRBasicBlock, rewrite: boolean) {
    let snapshot = inputs.get(block)!;
    const live = new Set(snapshot);
    for (const inst of block.instructions) {
      if (!live.size) break;
      if (inst.unlifted?.length || instructionHasStateBarrier(inst)) {
        live.clear();
        break;
      }
      if (rewrite && !visit) {
        if (trackCopies || snapshot.size !== live.size) {
          snapshot = new Set(live);
        }
        liveAt.set(inst.addr, snapshot);
      }
      const effects = instructionExprs(inst);
      // In receiver mode every name represents the same entry value.
      // Only unguarded, full-width pointer copies introduce a new alias.
      const copy = trackCopies && effects.length === 1 &&
          inst.opcode === IROpcode.Assign &&
          effects[0] instanceof AssignExpression
        ? effects[0]
        : undefined;
      const alias = copy?.src instanceof RegisterExpression &&
          copy.dst instanceof RegisterExpression &&
          !copy.dst.register.temporary &&
          live.has(copy.src.register.name) &&
          copy.src.register.size === copy.dst.register.size &&
          copy.dst.register.size ===
            arch.pointerSizeForRegister(copy.dst.register.name) * 8
        ? copy.dst.register.name
        : undefined;
      for (const effect of effects) {
        // A guarded sequence may write a register before a later nested read.
        const guarded = effect instanceof ConditionalEffectExpression;
        if (rewrite && !guarded) visit?.(effect, live, inst, false);
        someExpressionRegisterWrite(effect, (name) => {
          kill(name, live, arch);
          return false;
        });
        if (rewrite && guarded) visit?.(effect, live, inst, false);
      }
      for (const name of inst.registerWrites ?? []) kill(name, live, arch);
      if (inst.isCall()) {
        for (const name of live) {
          if (!arch.isPreservedByCall(inst, name)) live.delete(name);
        }
      } else {
        const dst = operandRegisterWrite(inst);
        if (dst) kill(dst.name, live, arch);
        if (alias) live.add(alias);
      }
      if (rewrite && inst.flagResult) {
        visit?.(inst.flagResult, live, inst, true);
      }
    }
    return live;
  }
  const pending = new Set([entry]);
  for (const block of pending) {
    pending.delete(block);
    const live = transfer(block, false);
    for (const next of block.successors) {
      const old = inputs.get(next);
      if (!old) {
        inputs.set(next, new Set(live));
        pending.add(next);
      } else {
        for (const name of old) {
          if (!live.has(name)) {
            old.delete(name);
            pending.add(next);
          }
        }
      }
    }
  }
  for (const block of inputs.keys()) transfer(block, true);
  return liveAt;
}

function kill(name: string, live: Set<string>, arch: ArchModel) {
  for (const alias of arch.overlappingRegisters(name)) live.delete(alias);
}
