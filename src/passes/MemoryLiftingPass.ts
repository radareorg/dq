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
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  hasFixedBaseOffset,
  instructionExprs,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  memoryReference,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import {
  mayAlias,
  sameStorage,
  storageBitWidth,
  storageOffset,
} from "../ir/Storage.ts";

interface StoredValue {
  ref: IRMemoryRef;
  value: IRExpression;
  width: number;
  base: string;
  source?: string;
}

export class MemoryLiftingPass implements OptimizationPass {
  name = "MemoryLifting";
  private log = new Logger("MemoryLiftingPass");

  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  apply(fn: IRFunction): void {
    if (fn.attributes.naked || fn.attributes.interrupt) return;
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    // VM slots carry semantic references, floats and wide values. Their
    // interpreter register/memory widths do not describe native bit stores.
    if (fn.callsPreserveRegisters || fn.javascriptVm) return;
    for (const block of fn.basicBlocks.values()) this.liftInBlock(block);
  }

  private liftInBlock(block: IRBasicBlock): void {
    // Displacement selects a candidate. Only exact storage permits forwarding.
    const stored = new Map<bigint, StoredValue>();
    const invalidateRegister = (name: string): void => {
      const overlaps = this.arch.overlappingRegisters(name);
      for (const [key, fact] of stored) {
        if (
          overlaps.has(fact.base) || (fact.source && overlaps.has(fact.source))
        ) {
          stored.delete(key);
        }
      }
    };
    for (const inst of block.instructions) {
      if (
        inst.isCall() && inst.callSummary?.effects?.memory === "none" &&
        !inst.unlifted?.length
      ) {
        // Purity preserves memory, not caller-saved registers used by a slot.
        for (const [key, fact] of stored) {
          if (
            !this.arch.isPreservedByCall(inst, fact.base) ||
            fact.source && !this.arch.isPreservedByCall(inst, fact.source)
          ) stored.delete(key);
        }
        continue;
      }
      const effects = instructionExprs(inst);
      if (
        inst.unlifted?.length || inst.setsFlags ||
        inst.opcode === IROpcode.Call ||
        inst.opcode === IROpcode.Cmov ||
        inst.opcode === IROpcode.Invalid || inst.opcode === IROpcode.Ret ||
        inst.isJump() || effects.length === 0
      ) {
        stored.clear();
        continue;
      }
      for (const effect of effects) {
        if (!(effect instanceof AssignExpression)) {
          stored.clear();
          continue;
        }
        if (!this.pureValue(effect.src)) stored.clear();
        const target = effect.dst as unknown;
        const memory = memoryReference(effect.dst);
        if (memory) {
          for (const [key, fact] of stored) {
            if (mayAlias(fact.ref, memory, this.arch)) stored.delete(key);
          }
          const slot = this.exactSlot(memory);
          if (!slot) continue;
          const value = this.storedValue(effect.src, slot.width);
          if (value) stored.set(slot.key, { ...slot, ...value, ref: memory });
          continue;
        }
        const register = target instanceof RegisterExpression
          ? target.register
          : target instanceof IRRegister
          ? target
          : undefined;
        if (!register) {
          stored.clear();
          continue;
        }
        if (effect.src instanceof MemoryExpression) {
          const slot = this.exactSlot(effect.src.memref);
          const fact = slot && stored.get(slot.key);
          if (
            fact && sameStorage(fact.ref, effect.src.memref, this.arch) &&
            this.arch.registerBitWidth(register.name) === fact.width &&
            this.arch.registerBank(register.name) === "gpr" &&
            this.integerType(register.typeInfo, fact.width)
          ) {
            effect.src = fact.value;
            this.log.debug(`Lifted load at ${inst.addr.toString(16)}`);
          }
        }
        // The load reads the old value before its own destination is written.
        invalidateRegister(register.name);
      }
      if (inst.exprs?.length) inst.expr = inst.exprs[inst.exprs.length - 1];
    }
  }

  private exactSlot(ref: IRMemoryRef): {
    key: bigint;
    base: string;
    width: number;
  } | undefined {
    if (
      !hasFixedBaseOffset(ref) || ref.base.temporary || ref.hardwareRegister ||
      !this.arch.isStackBase(ref.base.name)
    ) return undefined;
    const width = storageBitWidth(ref);
    if (!width || !this.integerType(ref.typeInfo, width)) return undefined;
    const key = storageOffset(ref);
    if (key !== undefined) return { key, base: ref.base.name, width };
  }

  private storedValue(value: IRExpression, width: number): {
    value: IRExpression;
    source?: string;
  } | undefined {
    if (value instanceof ConstantExpression) {
      if (
        !this.integerType(value.constant.typeInfo, width) ||
        (value.constant as any).floatComment !== undefined
      ) return undefined;
      const integer = exactInteger(value.constant.value);
      if (integer === undefined) return undefined;
      const bits = BigInt.asUintN(width, integer);
      const normalized = bits <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(bits)
        : bits;
      const constant = new IRConstant(normalized, width);
      if (bits === integer) {
        Object.assign(constant, value.constant, {
          value: normalized,
          size: width,
        });
      }
      return { value: new ConstantExpression(constant) };
    }
    if (
      value instanceof RegisterExpression &&
      this.arch.registerBitWidth(value.register.name) === width &&
      this.arch.registerBank(value.register.name) === "gpr" &&
      this.integerType(value.register.typeInfo, width)
    ) {
      const reg = new IRRegister(
        value.register.name,
        value.register.size,
        value.register.typeInfo,
      );
      reg.entry = value.register.entry;
      reg.readAt = value.register.readAt;
      return { value: new RegisterExpression(reg), source: reg.name };
    }
    return undefined;
  }

  /** Unsupported typed views may require a bitcast rather than a value copy. */
  private integerType(type: TypeInfo | undefined, width: number): boolean {
    return !type || (type.size === width &&
      (type.isPointer || type.name === `int${width}_t` ||
        type.name === `uint${width}_t`));
  }

  private pureValue(value: IRExpression): boolean {
    if (
      value instanceof ConstantExpression ||
      value instanceof RegisterExpression ||
      value instanceof MemoryExpression
    ) return true;
    if (value instanceof UnaryOpExpression) {
      return this.pureValue(value.operand);
    }
    if (value instanceof BinaryOpExpression) {
      return this.pureValue(value.left) && this.pureValue(value.right);
    }
    if (value instanceof ConditionalExpression) {
      return this.pureValue(value.condition) &&
        this.pureValue(value.whenTrue) && this.pureValue(value.whenFalse);
    }
    if (value instanceof ConversionExpression) {
      return this.pureValue(value.value) &&
        (!value.size || this.pureValue(value.size));
    }
    return false;
  }
}
