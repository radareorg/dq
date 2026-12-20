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
  IRRegister,
  RegisterExpression,
  walkIRExpression,
} from "../ir/IR.ts";

/** An entry assumption is usable only if every path preserves its storage.
 * Intersect at joins, including backedges to the function entry. Never
 * rewrite during the solve, since a later predecessor can remove a fact. */
export function visitEntryReads(
  fn: IRFunction,
  arch: ArchModel,
  names: Iterable<string>,
  visit: (
    expr: IRExpression,
    live: ReadonlySet<string>,
    inst: IRInstruction,
    flag: boolean,
  ) => void,
) {
  const inputs = new Map<IRBasicBlock, Set<string>>();
  const entry = fn.basicBlocks.get(fn.addr);
  if (!entry) return;
  inputs.set(entry, new Set(names));
  function transfer(block: IRBasicBlock, rewrite: boolean) {
    const live = new Set(inputs.get(block));
    for (const inst of block.instructions) {
      if (!live.size) break;
      if (inst.unlifted?.length || instructionHasStateBarrier(inst)) {
        live.clear();
        break;
      }
      const effects = instructionExprs(inst);
      for (const effect of effects) {
        // A guarded sequence may write a register before a later nested read.
        const guarded = effect instanceof ConditionalEffectExpression;
        if (rewrite && !guarded) visit(effect, live, inst, false);
        walkIRExpression(effect, {
          visitExpression(expr) {
            if (!(expr instanceof AssignExpression)) return;
            const dst = expr.dst instanceof RegisterExpression
              ? expr.dst.register
              : expr.dst;
            if (dst instanceof IRRegister) kill(dst.name, live, arch);
          },
        });
        if (rewrite && guarded) visit(effect, live, inst, false);
      }
      if (inst.isCall()) {
        for (const name of live) {
          if (!arch.isPreservedByCall(inst, name)) live.delete(name);
        }
      } else if (inst.opcode === IROpcode.Cmov || !effects.length) {
        const dst = inst.operands[0];
        if (dst instanceof IRRegister) kill(dst.name, live, arch);
      }
      if (rewrite && inst.flagResult) visit(inst.flagResult, live, inst, true);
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
}

function kill(name: string, live: Set<string>, arch: ArchModel) {
  for (const alias of arch.overlappingRegisters(name)) live.delete(alias);
}
