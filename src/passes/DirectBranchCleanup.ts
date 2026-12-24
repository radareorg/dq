import { directBranch } from "../analysis/DirectBranch.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  IROpcode,
  someRegisterWrite,
} from "../ir/IR.ts";

// Find the next common destination of a direct branch. Every block
// between the branch and destination must be a private jump-only block.
// The layout check also excludes paths that skip unrelated code.
function convergence(
  layout: IRBasicBlock[],
  start: number,
  head: IRBasicBlock,
  arch: ArchModel,
) {
  if (!directBranch(head, arch)) return;
  const pending = new Set(head.successors);
  const region = new Set([head]);
  for (let i = start; i < layout.length; i++) {
    const next = layout[i];
    if (
      !pending.delete(next) || !next.instructions.length ||
      [...next.predecessors].some((p) => !region.has(p))
    ) return;
    if (!pending.size) return i;
    if (
      next.instructions.length !== 1 ||
      next.instructions[0].opcode !== IROpcode.Jmp ||
      !directBranch(next, arch)
    ) return;
    region.add(next);
    for (const to of next.successors) pending.add(to);
  }
}

// Run before reaching definitions and loop discovery. Keep the original
// instruction objects for address-based consumers and record bypassed edges.
export function simplifyDirectBranches(fn: IRFunction, arch: ArchModel) {
  if (
    fn.basicBlocks.size < 2 || fn.exceptionHandlers.length ||
    fn.samples?.length ||
    fn.observableRegisters || fn.sourceRegisters || fn.attributes.interrupt
  ) return;
  const layout = [...fn.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
  if (layout[0] !== fn.entryBlock || layout[0].addr !== fn.addr) return;
  // Indirect entries, delayed transfers and back edges need their original
  // boundaries. Require a closed, symmetric graph with no overlapping blocks.
  for (const [i, block] of layout.entries()) {
    if (
      block.switchOp || i && layout[i - 1].endAddr > block.addr ||
      block.instructions.some((inst) =>
        inst.delaySlots || inst.hardwareLoopLatch || inst.unlifted?.length ||
        instructionHasStateBarrier(inst) ||
        inst.refs?.some((ref) =>
          ref.type === "DATA" && ref.addr !== undefined &&
          fn.basicBlocks.has(ref.addr)
        ) ||
        (inst.isJump()
          ? inst !== block.instructions.at(-1) || !directBranch(block, arch)
          : !inst.isReturn() && !inst.isCall() &&
            (inst.opType?.endsWith("jmp") ||
              someRegisterWrite(inst, (name) => arch.isProgramCounter(name))))
      )
    ) return;
    for (const pred of block.predecessors) {
      if (
        fn.basicBlocks.get(pred.addr) !== pred || !pred.successors.has(block)
      ) return;
    }
    for (const dest of block.successors) {
      if (
        dest.addr <= block.addr || fn.basicBlocks.get(dest.addr) !== dest ||
        !dest.predecessors.has(block)
      ) return;
    }
  }
  for (let i = 0; i < layout.length; i++) {
    const head = layout[i];
    while (true) {
      const end = convergence(layout, i + 1, head, arch);
      if (end === undefined) break;
      const dest = layout[end];
      const skipped = head.bypassedJumps ??= [];
      skipped.push(head.instructions.pop()!);
      head.successors.clear();
      for (let j = i + 1; j <= end; j++) {
        const block = layout[j];
        if (block !== dest) skipped.push(block.instructions[0]);
        fn.basicBlocks.delete(block.addr);
        if (fn.exitBlocks.delete(block)) fn.exitBlocks.add(head);
      }
      for (const inst of dest.instructions) head.addInstruction(inst);
      for (const succ of dest.successors) {
        succ.predecessors.delete(dest);
        head.addSuccessor(succ);
      }
      i = end;
    }
  }
}
