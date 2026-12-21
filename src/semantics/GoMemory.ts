import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { storageBitWidth } from "../ir/Storage.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import {
  type Snapshot,
  snapshotBefore,
  snapshotWords,
} from "../passes/DefinitionState.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

/** Split vector copies into word lanes so boxed structs retain all their fields. */
export function splitGoCopies(fn: IRFunction): void {
  const lane = (reg: IRRegister, index: number) => {
    const name = `${reg.name}_word${index}`;
    if (!fn.locals.some((v) => v.name === name)) {
      fn.locals.push({
        name,
        type: TypeInfo.integer(64, false),
        synthetic: true,
      });
    }
    const part = new IRRegister(name, 64, TypeInfo.integer(64, false));
    part.temporary = true;
    return new RegisterExpression(part);
  };
  const part = (
    value: IRExpression,
    index: number,
  ): IRExpression | undefined => {
    if (value instanceof RegisterExpression && value.register.size === 128) {
      return lane(value.register, index);
    }
    if (value instanceof MemoryExpression) {
      const m = value.memref;
      const width = m.sizeUnit === "bytes" ? (m.size ?? 0) * 8 : m.size;
      if (width !== 128) return undefined;
      return new MemoryExpression(
        new IRMemoryRef(
          m.base,
          Number(m.offset ?? 0) + 8 * index,
          m.index,
          m.scale,
          64,
          TypeInfo.integer(64, false),
          "bits",
        ),
      );
    }
    if (value instanceof ConstantExpression) {
      const word = BigInt.asUintN(
        64,
        BigInt(value.constant.value) >> BigInt(index * 64),
      );
      return new ConstantExpression(
        new IRConstant(word, 64, TypeInfo.integer(64, false)),
      );
    }
    return undefined;
  };
  for (const bb of fn.basicBlocks.values()) {
    for (const inst of bb.instructions) {
      const effects = instructionExprs(inst).flatMap((effect) => {
        if (!(effect instanceof AssignExpression)) {
          return [effect];
        }
        const dst = effect.dst instanceof IRMemoryRef
          ? new MemoryExpression(effect.dst)
          : effect.dst;
        if (!(dst instanceof IRExpression)) return [effect];
        const width = dst instanceof RegisterExpression
          ? dst.register.size
          : dst instanceof MemoryExpression
          ? (dst.memref.sizeUnit === "bytes"
            ? (dst.memref.size ?? 0) * 8
            : dst.memref.size)
          : 0;
        if (width !== 128) return [effect];
        const d = [part(dst, 0), part(dst, 1)],
          s = [part(effect.src, 0), part(effect.src, 1)];
        return d.every(Boolean) && s.every(Boolean)
          ? d.map((v, i) => new AssignExpression(v!, s[i]!))
          : [effect];
      });
      if (effects.length) {
        inst.exprs = effects;
        inst.expr = effects.at(-1);
      }
    }
  }
}

export interface GoMemoryLocation {
  base: string;
  offset: number;
}
export interface GoMemoryValue {
  value: IRExpression;
  at: IRInstruction;
  store?: IRInstruction;
}

function memoryDestination(effect: IRExpression): IRMemoryRef | undefined {
  if (!(effect instanceof AssignExpression)) return undefined;
  return effect.dst instanceof MemoryExpression
    ? effect.dst.memref
    : effect.dst instanceof IRMemoryRef
    ? effect.dst
    : undefined;
}
export function memoryBytes(mem: IRMemoryRef): number {
  return mem.sizeUnit === "bytes" ? mem.size ?? 8 : (mem.size ?? 64) / 8;
}

/** Read compiler-owned frame storage in one coordinate system, preserving producer times. */
export class GoStackMemory {
  private positions = new Map<
    IRInstruction,
    { block: IRBasicBlock; index: number }
  >();
  constructor(
    fn: IRFunction,
    private snapshots: ReadonlyMap<number, Snapshot>,
    private arch: ArchModel,
  ) {
    for (const block of fn.basicBlocks.values()) {
      block.instructions.forEach((inst, index) =>
        this.positions.set(inst, { block, index })
      );
    }
  }
  private register(name: string, at: IRInstruction): IRExpression | undefined {
    return snapshotBefore(this.snapshots, at)?.regs.get(
      this.arch.canonicalRegister(name) ?? name,
    ) ?? undefined;
  }
  address(
    value: IRExpression,
    at: IRInstruction,
    depth = 0,
  ): GoMemoryLocation | undefined {
    if (depth > 30) return undefined;
    if (value instanceof RegisterExpression) {
      // Reaching definitions express saved pointers relative to the entry SP.
      if (this.arch.isStackBase(value.register.name)) {
        return { base: value.register.name, offset: 0 };
      }
      const known = this.register(value.register.name, at);
      return known && !sameIRValue(known, value)
        ? this.address(known, at, depth + 1)
        : undefined;
    }
    if (
      value instanceof BinaryOpExpression &&
      (value.op === BinaryOperator.Add || value.op === BinaryOperator.Sub) &&
      value.right instanceof ConstantExpression
    ) {
      const base = this.address(value.left, at, depth + 1);
      const offset = Number(value.right.constant.value) *
        (value.op === BinaryOperator.Add ? 1 : -1);
      return base && Number.isSafeInteger(offset + base.offset)
        ? { ...base, offset: base.offset + offset }
        : undefined;
    }
    return undefined;
  }
  baseAddress(
    register: IRRegister,
    at: IRInstruction,
  ): GoMemoryLocation | undefined {
    const current = this.arch.isStackBase(register.name) && !register.entry
      ? this.register(register.name, at)
      : undefined;
    return this.address(current ?? new RegisterExpression(register), at);
  }
  private destination(
    mem: IRMemoryRef,
    at: IRInstruction,
  ): GoMemoryLocation | undefined {
    if (!mem.base || mem.index || mem.addressMask !== undefined) {
      return undefined;
    }
    const base = this.baseAddress(mem.base, at),
      offset = Number(mem.offset ?? 0);
    return base && Number.isSafeInteger(base.offset + offset)
      ? { ...base, offset: base.offset + offset }
      : undefined;
  }
  read(
    location: GoMemoryLocation,
    at: IRInstruction,
    size = 8,
  ): GoMemoryValue | undefined {
    if (!Number.isInteger(size) || size < 1 || size > 8) return undefined;
    const position = this.positions.get(at);
    if (position) {
      for (let i = position.index - 1; i >= 0; i--) {
        const store = position.block.instructions[i];
        if (store.isCall()) break;
        if (instructionHasStateBarrier(store)) return;
        for (const effect of [...instructionExprs(store)].reverse()) {
          if (effect instanceof ConditionalEffectExpression) return;
          const mem = memoryDestination(effect);
          if (!mem) continue;
          const dst = this.destination(mem, store);
          // An unresolved write can alias the frame: retain memory instead of guessing.
          const bits = storageBitWidth(mem);
          if (!dst || dst.base !== location.base || !bits) return;
          const offset = location.offset - dst.offset, width = bits / 8;
          if (offset >= width || offset + size <= 0) continue;
          // Even a single newer byte prevents forwarding the older word.
          if (offset < 0 || offset + size > width) return;
          let value = (effect as AssignExpression).src;
          if (value instanceof RegisterExpression) {
            value = this.arch.isZeroRegister(value.register.name)
              ? new ConstantExpression(new IRConstant(0, 64))
              : this.register(value.register.name, store) ?? value;
          }
          if (offset || size < width) {
            const mask = (1n << BigInt(size * 8)) - 1n;
            if (value instanceof ConstantExpression) {
              const raw = exactInteger(value.constant.value);
              if (raw === undefined || !value.integer) return;
              value = new ConstantExpression(
                new IRConstant(
                  (raw >> BigInt(offset * 8)) & mask,
                  size * 8,
                ),
              );
            } else {value = new BinaryOpExpression(
                BinaryOperator.And,
                new BinaryOpExpression(
                  BinaryOperator.UShr,
                  value,
                  new ConstantExpression(new IRConstant(offset * 8, 64)),
                ),
                new ConstantExpression(new IRConstant(mask, size * 8)),
              );}
          }
          return { value, at: store, store };
        }
      }
    }
    const frame = this.baseAddress(new IRRegister(location.base, 64), at);
    const offset = location.offset -
      (frame?.base === location.base ? frame.offset : 0);
    const snapshot = snapshotBefore(this.snapshots, at);
    const value = snapshot &&
      snapshotWords(
        snapshot,
        (base) => this.arch.sameRegister(base, location.base),
        size * 8,
      ).get(offset);
    return value ? { value, at } : undefined;
  }
  /** Only stores whose complete values were captured, and which fit inside this object. */
  discardCapturedStores(
    stores: ReadonlySet<IRInstruction>,
    object: GoMemoryLocation,
    size: number,
  ): IRInstruction[] {
    const empty: IRInstruction[] = [];
    for (const store of stores) {
      const remaining = instructionExprs(store).filter((effect) => {
        const mem = memoryDestination(effect);
        if (!mem) return true;
        const dst = this.destination(mem, store);
        return !dst || !storageBitWidth(mem) || dst.base !== object.base ||
          dst.offset < object.offset ||
          dst.offset + memoryBytes(mem) > object.offset + size;
      });
      store.exprs = remaining;
      store.expr = remaining.at(-1);
      if (!remaining.length) empty.push(store);
    }
    return empty;
  }
}
