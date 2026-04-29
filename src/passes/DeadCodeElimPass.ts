// src/passes/DeadCodeElimPass.ts
// -----------------------------------------------------------------------------
// Dead Code Elimination Pass
// Removes instructions whose results are not used, recursively.
// Based on SSA concepts for efficient analysis.
// -----------------------------------------------------------------------------

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRInstruction,
  RegisterExpression,
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";

export class DeadCodeElimPass implements OptimizationPass {
  name = "DeadCodeElim";
  private log = new Logger("DeadCodeElimPass");

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    // Collect all uses
    const useCount = new Map<string, number>();
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        this.collectUses(inst.expr, useCount);
      }
    }

    // Remove unused instructions
    let changed = true;
    while (changed) {
      changed = false;
      for (const block of fn.basicBlocks.values()) {
        const newInsts: IRInstruction[] = [];
        for (const inst of block.instructions) {
          if (this.isUsed(inst, useCount)) {
            newInsts.push(inst);
          } else {
            changed = true;
            this.log.debug(
              `Removed dead instruction at ${inst.addr.toString(16)}`,
            );
          }
        }
        block.instructions = newInsts;
      }
    }
  }

  private collectUses(
    expr: IRExpression | undefined,
    useCount: Map<string, number>,
  ): void {
    if (!expr) return;
    if (expr instanceof RegisterExpression) {
      const key = expr.register.name;
      useCount.set(key, (useCount.get(key) || 0) + 1);
    }
    // Recurse into subexpressions
    if (expr instanceof AssignExpression) {
      this.collectUses(expr.src, useCount);
    }
  }

  private isUsed(inst: IRInstruction, useCount: Map<string, number>): boolean {
    if (
      inst.opcode === "ret" || inst.opcode === "jmp" ||
      inst.opcode === "cjmp" || inst.opcode === "call"
    ) {
      return true; // Control flow
    }
    if (inst.expr instanceof AssignExpression) {
      const dst = inst.expr.dst;
      if (dst instanceof RegisterExpression) {
        return (useCount.get(dst.register.name) || 0) > 0;
      }
    }
    return true; // Conservative
  }
}
