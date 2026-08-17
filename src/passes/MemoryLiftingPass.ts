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
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IRRegister,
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
    let changed = true;
    let iterations = 0;
    while (changed && iterations < 10) {
      changed = false;
      iterations++;
      for (const block of fn.basicBlocks.values()) {
        changed = this.liftInBlock(block) || changed;
      }
    }
  }

  /** Perform peephole lifting within a single block */
  private liftInBlock(block: IRBasicBlock): boolean {
    let changed = false;
    const instructions = block.instructions;
    // Map from memory key to last stored expression
    const memMap = new Map<string, IRExpression>();

    for (let i = 0; i < instructions.length; i++) {
      const inst = instructions[i];
      if (inst.expr instanceof AssignExpression) {
        const dst = inst.expr.dst;
        const src = inst.expr.src;
        if (dst instanceof MemoryExpression) {
          const key = this.getMemoryKey(dst.memref);
          if (key) {
            memMap.set(key, src);
          }
        } else if (dst instanceof RegisterExpression) {
          // If assigning to register, check if it's a load
          if (src instanceof MemoryExpression) {
            const key = this.getMemoryKey(src.memref);
            if (key && memMap.has(key)) {
              // Replace load with the stored value
              inst.expr.src = memMap.get(key)!;
              changed = true;
              this.log.debug(`Lifted load at ${inst.addr.toString(16)}`);
            }
          }
        }
      }
    }
    return changed;
  }

  /** Get a key for memory reference, only for stack slots */
  private getMemoryKey(memref: IRMemoryRef): string | null {
    if (memref.base && this.arch.isStackBase(memref.base.name)) {
      return `${memref.base.name}:${memref.offset}`;
    }
    return null;
  }
}
