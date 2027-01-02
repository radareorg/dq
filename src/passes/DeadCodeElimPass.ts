// Drop instructions only when all their writes are unused and all effects are modeled.

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  collectRegisterReads,
  instructionExprs,
  instructionHasStateBarrier,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  isPlainValue,
  RegisterExpression,
  someIRExpression,
  SourceValueExpression,
  SystemEffectExpression,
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
    // VM call frames and returns can read registers only described by OPEX.
    if (
      fn.javascriptVm || fn.observableRegisters || fn.attributes.naked ||
      fn.attributes.interrupt
    ) return;
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    let observesUnmodeledRegisters = false;
    walkIR(fn, {
      visitInstruction: (inst) => {
        if (
          inst.opcode === IROpcode.Call || inst.opcode === IROpcode.Invalid ||
          inst.unlifted?.length || inst.sourceStatement !== undefined ||
          inst.sourceCondition || inst.sourceReturn !== undefined ||
          inst.sourceCall ||
          inst.sourceSwitch || inst.sourceThrow || inst.explicitCallArgs?.length
        ) observesUnmodeledRegisters = true;
      },
      visitExpression: (expr) => {
        if (
          expr instanceof UnknownEffectExpression ||
          expr instanceof SourceValueExpression ||
          expr instanceof SystemEffectExpression && expr.clobbers === "all"
        ) {
          observesUnmodeledRegisters = true;
        }
      },
    });

    // Calls can use custom conventions or hidden inputs beyond default ABI
    // arguments. Opaque/partially modeled effects can observe arbitrary state.
    if (observesUnmodeledRegisters) {
      this.log.debug("Skip DCE for unknown inputs");
      return;
    }
    const live = new Set<IRInstruction>();
    const definitions = new Map<string, IRInstruction[]>();
    const reads = new Set<string>();
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        const effects = instructionExprs(inst);
        const writes = this.removableWrites(inst);
        if (writes) {
          // Index each definition under every view that can read it.
          // Keep all possible producers across joins and partial writes.
          for (const dst of writes) {
            for (const name of this.arch.registerViews(dst)) {
              const defs = definitions.get(name);
              if (defs) defs.push(inst);
              else definitions.set(name, [inst]);
            }
          }
          continue;
        }
        live.add(inst);
        collectRegisterReads(inst, reads);
        if (inst.branchPredicate) reads.add(inst.branchPredicate.name);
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
          ) {
            this.log.debug("Skip DCE for unknown return");
            return;
          }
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
          effects.length === 0 || inst.setsFlags || inst.packed ||
          inst.flagResult ||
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
              if (operand.base) reads.add(operand.base.name);
              if (operand.index) reads.add(operand.index.name);
            }
          }
        }
      }
    }

    // Set iteration includes newly discovered names. Only live instructions
    // contribute reads, so a dead chain or cycle cannot keep itself alive.
    for (const name of reads) {
      for (const inst of definitions.get(name) ?? []) {
        if (live.has(inst)) continue;
        live.add(inst);
        collectRegisterReads(inst, reads);
      }
    }
    for (const block of fn.basicBlocks.values()) {
      block.instructions = block.instructions.filter((inst) => {
        if (live.has(inst)) return true;
        this.log.debug(`Removed dead instruction at ${inst.addr.toString(16)}`);
        return false;
      });
    }
  }

  private removableWrites(inst: IRInstruction): Set<string> | undefined {
    if (
      inst.isReturn() || inst.isJump() || inst.isCall() ||
      inst.opcode === IROpcode.Trap || inst.opcode === IROpcode.Cmp ||
      inst.setsFlags || inst.flagResult || inst.packed ||
      inst.hardwareLoopLatch || inst.delaySlots || inst.branchPredicate ||
      inst.sampledCallee || inst.conditionalCall ||
      inst.foldedInto !== undefined || instructionHasStateBarrier(inst)
    ) return;
    const writes = new Set<string>();
    for (const effect of instructionExprs(inst)) {
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression) ||
        !isPlainValue(effect.src, false) ||
        someIRExpression(effect.src, (n) =>
          n instanceof BinaryOpExpression &&
          ["/", "%", "~/", "~%"].includes(n.op))
      ) return;
      const name = effect.dst.register.name;
      if (
        this.arch.isProgramCounter(name) || this.arch.isStackBase(name) ||
        this.arch.isLinkRegister(name) || this.arch.isFlagRegister(name)
      ) return;
      writes.add(name);
    }
    // A lifted value can be dead while an implicit output is still observed.
    for (const reg of inst.registerWrites ?? []) {
      if (
        ![...writes].some((dst) => this.arch.registerWriteDefines(dst, reg))
      ) return;
    }
    return writes.size ? writes : undefined;
  }
}
