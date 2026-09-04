// src/passes/MemoryLiftingPass.ts
// -----------------------------------------------------------------------------
// Memory Lifting Pass
// Lifts stack memory accesses to registers where possible, based on dependency analysis.
// Simplifies decompiled code by eliminating unnecessary loads/stores.
// Inspired by SSA optimization passes.
// -----------------------------------------------------------------------------

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRMemoryRef,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";

export class MemoryLiftingPass implements OptimizationPass {
  name = "MemoryLifting";
  private log = new Logger("MemoryLiftingPass");

  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    for (const block of fn.basicBlocks.values()) this.liftInBlock(block);
  }

  /** Perform peephole lifting within a single block */
  private liftInBlock(block: IRBasicBlock): void {
    // Map from memory key to last stored expression
    const memMap = new Map<string, IRExpression>();

    for (const inst of block.instructions) {
      if (!(inst.expr instanceof AssignExpression)) continue;
      const { dst, src } = inst.expr;
      if (dst instanceof MemoryExpression) {
        const key = this.getMemoryKey(dst.memref);
        if (key) memMap.set(key, src);
      } else if (
        dst instanceof RegisterExpression && src instanceof MemoryExpression
      ) {
        const key = this.getMemoryKey(src.memref);
        if (key && memMap.has(key)) {
          inst.expr.src = memMap.get(key)!;
          this.log.debug(`Lifted load at ${inst.addr.toString(16)}`);
        }
      }
    }
  }

  /** Get a key for memory reference, only for stack slots */
  private getMemoryKey(memref: IRMemoryRef): string | null {
    if (memref.base && this.arch.isStackBase(memref.base.name)) {
      return `${memref.base.name}:${memref.offset}`;
    }
    return null;
  }
}
