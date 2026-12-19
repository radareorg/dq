// Drop instructions only when all their writes are unused and all effects are modeled.

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  isPlainValue,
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
      },
    });

    // Calls can use custom conventions or hidden inputs beyond default ABI
    // arguments. Opaque/partially modeled effects can observe arbitrary state.
    if (observesUnmodeledRegisters) return;
    const reads = new Set<string>();
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        const effects = instructionExprs(inst);
        for (const effect of effects) {
          this.collectUses(effect, reads);
        }
        // A throwing function can return an error even with a void result.
        if (inst.isReturn()) {
          const error = this.arch.errorRegisterName();
          if (error) reads.add(error);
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
            reads.add(name);
          }
          if (fn.returnRegister) reads.add(fn.returnRegister);
          for (
            const type of fn.returnType
              ? [fn.returnType.name]
              : ["float", "double"]
          ) {
            const storage = this.arch.returnStorageForType(type);
            if (storage) reads.add(storage);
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
              reads.add(operand.name);
            } else if (operand instanceof IRMemoryRef) {
              this.collectMemoryUses(operand, reads);
            }
          }
        }
      }
    }

    // The read set is fixed, so filtering it again cannot remove more code.
    for (const block of fn.basicBlocks.values()) {
      block.instructions = block.instructions.filter((inst) => {
        const used = this.isUsed(inst, reads);
        if (!used) {
          this.log.debug(
            `Removed dead instruction at ${inst.addr.toString(16)}`,
          );
        }
        return used;
      });
    }
  }

  private collectUses(
    expr: IRExpression | undefined,
    reads: Set<string>,
  ): void {
    if (!expr) return;
    if (expr instanceof RegisterExpression) {
      reads.add(expr.register.name);
      return;
    }
    if (expr instanceof AssignExpression) {
      this.collectUses(expr.src, reads);
      this.collectLocationUses(expr.dst, reads);
    } else if (expr instanceof UnaryOpExpression) {
      this.collectUses(expr.operand, reads);
    } else if (expr instanceof BinaryOpExpression) {
      this.collectUses(expr.left, reads);
      this.collectUses(expr.right, reads);
    } else if (expr instanceof ConditionalExpression) {
      this.collectUses(expr.condition, reads);
      this.collectUses(expr.whenTrue, reads);
      this.collectUses(expr.whenFalse, reads);
    } else if (expr instanceof ConditionalEffectExpression) {
      this.collectUses(expr.condition, reads);
      for (const effect of [...expr.whenTrue, ...expr.whenFalse]) {
        this.collectUses(effect, reads);
      }
    } else if (expr instanceof ConversionExpression) {
      this.collectUses(expr.value, reads);
      this.collectUses(expr.size, reads);
    } else if (
      expr instanceof OpaqueValueExpression ||
      expr instanceof SystemEffectExpression
    ) {
      for (const operand of expr.operands) this.collectUses(operand, reads);
    } else if (expr instanceof MemoryExpression) {
      this.collectMemoryUses(expr.memref, reads);
    }
  }

  private collectLocationUses(
    location: IRExpression,
    reads: Set<string>,
  ): void {
    if (location instanceof MemoryExpression) {
      this.collectMemoryUses(location.memref, reads);
    } else if (location instanceof IRMemoryRef) {
      this.collectMemoryUses(location, reads);
    }
  }

  private collectMemoryUses(
    memory: IRMemoryRef,
    reads: Set<string>,
  ): void {
    for (const register of [memory.base, memory.index]) {
      if (!register) continue;
      reads.add(register.name);
    }
  }

  private isUsed(inst: IRInstruction, reads: Set<string>): boolean {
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
      return this.arch.isRead(effect.dst.register.name, reads) ||
        !isPlainValue(effect.src);
    });
  }
}
