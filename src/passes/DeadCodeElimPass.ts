// src/passes/DeadCodeElimPass.ts
// -----------------------------------------------------------------------------
// Dead Code Elimination Pass
// Removes instructions whose results are not used, recursively.
// Based on SSA concepts for efficient analysis.
// -----------------------------------------------------------------------------

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasUnknownEffect,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";

export class DeadCodeElimPass implements OptimizationPass {
  name = "DeadCodeElim";
  private log = new Logger("DeadCodeElimPass");

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    const definitions = new Set<string>();
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        for (const effect of instructionExprs(inst)) {
          this.collectDefinitions(effect, definitions);
        }
      }
    }

    // Collect all uses
    const useCount = new Map<string, number>();
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        if (instructionHasUnknownEffect(inst)) {
          // An opaque effect may observe any register value established
          // before it. Removing such a definition would contradict the IR's
          // state-barrier contract, so conservatively make every function
          // register live when an opaque instruction remains.
          for (const register of definitions) {
            useCount.set(register, (useCount.get(register) || 0) + 1);
          }
        }
        for (const effect of instructionExprs(inst)) {
          this.collectUses(effect, useCount);
        }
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
      return;
    }
    if (expr instanceof AssignExpression) {
      this.collectUses(expr.src, useCount);
      this.collectLocationUses(expr.dst, useCount);
    } else if (expr instanceof UnaryOpExpression) {
      this.collectUses(expr.operand, useCount);
    } else if (expr instanceof BinaryOpExpression) {
      this.collectUses(expr.left, useCount);
      this.collectUses(expr.right, useCount);
    } else if (expr instanceof ConditionalExpression) {
      this.collectUses(expr.condition, useCount);
      this.collectUses(expr.whenTrue, useCount);
      this.collectUses(expr.whenFalse, useCount);
    } else if (expr instanceof ConditionalEffectExpression) {
      this.collectUses(expr.condition, useCount);
      for (const effect of [...expr.whenTrue, ...expr.whenFalse]) {
        this.collectUses(effect, useCount);
      }
    } else if (expr instanceof ConversionExpression) {
      this.collectUses(expr.value, useCount);
      this.collectUses(expr.size, useCount);
    } else if (expr instanceof OpaqueValueExpression) {
      for (const operand of expr.operands) this.collectUses(operand, useCount);
    } else if (expr instanceof MemoryExpression) {
      this.collectMemoryUses(expr.memref, useCount);
    }
  }

  private collectLocationUses(
    location: IRExpression,
    useCount: Map<string, number>,
  ): void {
    if (location instanceof MemoryExpression) {
      this.collectMemoryUses(location.memref, useCount);
    } else if (location instanceof IRMemoryRef) {
      this.collectMemoryUses(location, useCount);
    }
  }

  private collectMemoryUses(
    memory: IRMemoryRef,
    useCount: Map<string, number>,
  ): void {
    for (const register of [memory.base, memory.index]) {
      if (!register) continue;
      const key = register.name;
      useCount.set(key, (useCount.get(key) || 0) + 1);
    }
  }

  private collectDefinitions(
    expr: IRExpression,
    definitions: Set<string>,
  ): void {
    if (
      expr instanceof AssignExpression &&
      expr.dst instanceof RegisterExpression
    ) {
      definitions.add(expr.dst.register.name);
    }
    if (expr instanceof ConditionalEffectExpression) {
      for (const effect of [...expr.whenTrue, ...expr.whenFalse]) {
        this.collectDefinitions(effect, definitions);
      }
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
