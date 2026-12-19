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
  ConstantExpression,
  ConversionExpression,
  expressionHasHardwareRead,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
  walkIR,
} from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

export class DeadCodeElimPass implements OptimizationPass {
  name = "DeadCodeElim";
  private log = new Logger("DeadCodeElimPass");
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  apply(fn: IRFunction): void {
    if (
      fn.observableRegisters || fn.attributes.naked || fn.attributes.interrupt
    ) return;
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    const definitions = new Set<string>();
    let observesUnmodeledRegisters = false;
    walkIR(fn, {
      visitInstruction: (inst) => {
        if (
          inst.opcode === IROpcode.Call || inst.opcode === IROpcode.Invalid ||
          inst.unlifted?.length
        ) observesUnmodeledRegisters = true;
      },
      visitExpression: (expr) => {
        if (
          expr instanceof UnknownEffectExpression ||
          expr instanceof SystemEffectExpression && expr.clobbers === "all"
        ) {
          observesUnmodeledRegisters = true;
        }
        if (
          expr instanceof AssignExpression &&
          expr.dst instanceof RegisterExpression
        ) definitions.add(expr.dst.register.name);
      },
    });

    const useCount = new Map<string, number>();
    // Calls can use custom conventions or hidden inputs beyond default ABI
    // arguments. Opaque/partially modeled effects can observe arbitrary state.
    if (observesUnmodeledRegisters) {
      for (const register of definitions) this.addUse(register, useCount);
    }
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        const effects = instructionExprs(inst);
        for (const effect of effects) {
          this.collectUses(effect, useCount);
        }
        // A throwing function can return an error even with a void result.
        if (inst.isReturn()) {
          const error = this.arch.errorRegisterName();
          if (error) this.addUse(error, useCount);
        }
        if (
          inst.opcode === IROpcode.Ret &&
          (effects.length === 0 ||
            effects.every((effect) =>
              effect instanceof AssignExpression &&
              effect.dst instanceof RegisterExpression &&
              this.arch.isProgramCounter(effect.dst.register.name)
            )) &&
          fn.returnType?.name !== "void" &&
          !fn.callsPreserveRegisters && !fn.javascriptVm
        ) {
          // Without a result location any register definition could
          // supply this implicit return. No instructions have been removed yet.
          if (
            !inst.operands.length && !fn.returnRegister &&
            !this.arch.returnStorageForType(fn.returnType)
          ) return;
          for (const name of this.arch.returnRegisterAliases()) {
            this.addUse(name, useCount);
          }
          if (fn.returnRegister) this.addUse(fn.returnRegister, useCount);
          for (
            const type of fn.returnType
              ? [fn.returnType.name]
              : ["float", "double"]
          ) {
            const storage = this.arch.returnStorageForType(type);
            if (storage) this.addUse(storage, useCount);
          }
        }
        // Control operands include indirect targets and VM return values.
        // With no modeled effects (or implicit flags), every operand may be
        // an input; do not infer a write-only operand position from its name.
        if (
          effects.length === 0 || inst.setsFlags ||
          [
            IROpcode.Ret,
            IROpcode.Call,
            IROpcode.Cmp,
            IROpcode.Jmp,
            IROpcode.CJmp,
          ].includes(inst.opcode)
        ) {
          for (const operand of inst.operands) {
            if (operand instanceof IRRegister) {
              this.addUse(operand.name, useCount);
            } else if (operand instanceof IRMemoryRef) {
              this.collectMemoryUses(operand, useCount);
            }
          }
        }
      }
    }

    // The use map is fixed, so filtering it again cannot remove more code.
    for (const block of fn.basicBlocks.values()) {
      block.instructions = block.instructions.filter((inst) => {
        const used = this.isUsed(inst, useCount);
        if (!used) {
          this.log.debug(
            `Removed dead instruction at ${inst.addr.toString(16)}`,
          );
        }
        return used;
      });
    }
  }

  private addUse(name: string, useCount: Map<string, number>): void {
    for (const view of this.arch.overlappingRegisters(name)) {
      useCount.set(view, (useCount.get(view) || 0) + 1);
    }
  }

  private collectUses(
    expr: IRExpression | undefined,
    useCount: Map<string, number>,
  ): void {
    if (!expr) return;
    if (expr instanceof RegisterExpression) {
      this.addUse(expr.register.name, useCount);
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
    } else if (
      expr instanceof OpaqueValueExpression ||
      expr instanceof SystemEffectExpression
    ) {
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
      this.addUse(register.name, useCount);
    }
  }

  private isUsed(inst: IRInstruction, useCount: Map<string, number>): boolean {
    if (
      inst.opcode === IROpcode.Ret || inst.opcode === IROpcode.Jmp ||
      inst.opcode === IROpcode.CJmp || inst.opcode === IROpcode.Call ||
      inst.setsFlags || inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) {
      return true; // Control flow
    }
    const effects = instructionExprs(inst);
    return effects.length === 0 || effects.some((effect) => {
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression)
      ) return true;
      return (useCount.get(effect.dst.register.name) || 0) > 0 ||
        !this.discardableValue(effect.src);
    });
  }

  /** Only modeled value computations may disappear with a dead result. */
  private discardableValue(value: IRExpression): boolean {
    if (expressionHasHardwareRead(value)) return false;
    if (
      value instanceof ConstantExpression ||
      value instanceof RegisterExpression ||
      value instanceof MemoryExpression
    ) return true;
    if (value instanceof UnaryOpExpression) {
      return this.discardableValue(value.operand);
    }
    if (value instanceof BinaryOpExpression) {
      return this.discardableValue(value.left) &&
        this.discardableValue(value.right);
    }
    if (value instanceof ConditionalExpression) {
      return this.discardableValue(value.condition) &&
        this.discardableValue(value.whenTrue) &&
        this.discardableValue(value.whenFalse);
    }
    if (value instanceof ConversionExpression) {
      return this.discardableValue(value.value) &&
        (!value.size || this.discardableValue(value.size));
    }
    return false;
  }
}
