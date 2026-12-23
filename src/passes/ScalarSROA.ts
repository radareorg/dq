// Prove private scalar storage from the original accesses. Keep the memory
// effects intact for reaching definitions, loop detection and ABI recovery.
// The structurer binds each accepted address to a single typed local.
import {
  type Snapshot,
  snapshotBefore,
  snapshotWords,
} from "./DefinitionState.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryReference,
  OpaqueValueExpression,
  RegisterExpression,
  someIRExpression,
  SourceValueExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownValueExpression,
} from "../ir/IR.ts";
import {
  fixedStorage,
  storageBitWidth,
  storageOf,
  storageOffset,
} from "../ir/Storage.ts";
import {
  stackSlotFromMemoryRef,
  stackSlotFromRef,
  type StackSlotId,
} from "../structurer/StackSlot.ts";
import { typeShape } from "../types/CTypeParser.ts";

export interface ScalarSlot extends StackSlotId {
  width: number;
  type: TypeInfo;
  name: string;
  inferred: boolean;
  /** A single reaching copy, or just the value before the first update. */
  copy?: "invariant" | "initial";
}

interface Access {
  slot: StackSlotId;
  width: number;
  start: number;
  end: number;
  type?: TypeInfo;
  reads: boolean;
  copy: ScalarSlot["copy"];
  valid: boolean;
}

function integer(type: TypeInfo | undefined, width: number) {
  if (!type) return true;
  const shape = typeShape(type);
  return type.size === width && !type.isPointer && !type.isArray &&
    !shape?.pointerDepth &&
    !shape?.arraySuffix &&
    shape?.scalar?.category === "integer" && shape.scalar.bits === width &&
    !/\b(?:volatile|_Atomic)\b/.test(type.name);
}

export function stackScalars(
  fn: IRFunction,
  arch: ArchModel,
  snapshots: ReadonlyMap<number, Snapshot>,
): ScalarSlot[] {
  const entry = fn.basicBlocks.get(fn.addr);
  if (
    !entry || entry.predecessors.size || fn.observableRegisters ||
    fn.attributes.interrupt || fn.attributes.naked || fn.attributes.variadic ||
    fn.summary?.variadic || fn.args.some(isVariadicParameter) ||
    fn.args.some((a) => a.type.isPointer || a.type.isArray) ||
    fn.javascriptVm || fn.callsPreserveRegisters ||
    fn.exceptionHandlers.length ||
    fn.swiftResume || fn.goSignature
  ) return [];

  const frame = new Frame(arch, snapshots);
  // Visit the entry first regardless of the host's block enumeration.
  const blocks = new Set([entry, ...fn.basicBlocks.values()]);
  for (const block of blocks) {
    if (block !== entry && !block.predecessors.size) return [];
    frame.restoring = false;
    for (const inst of block.instructions) {
      if (!frame.visit(inst, block === entry, !block.successors.size)) {
        return [];
      }
    }
  }

  const { sp, fp, accesses } = frame;
  const ranges = [...accesses.values()].sort((a, b) => a.start - b.start);
  let previous: Access | undefined;
  for (const range of ranges) {
    if (previous && previous.end > range.start) {
      previous.valid = range.valid = false;
    }
    if (!previous || previous.end < range.end) previous = range;
  }
  const reserved = new Set(
    [...fn.locals, ...fn.args, ...fn.localVarFacts].map((v) => v.name),
  );
  const result: ScalarSlot[] = [];
  for (const range of ranges) {
    if (!range.valid || !range.reads) continue;
    const { slot, width, start, end, copy } = range;
    let type = range.type;
    let name: string | undefined, conflict = false;
    const check = (
      other: StackSlotId,
      n: string,
      t: TypeInfo | undefined,
      arg: boolean,
    ) => {
      const base = other.baseRole === "stack" ? sp : fp;
      if (base === undefined || !other.width) {
        conflict = true;
        return;
      }
      const at = base + other.offset;
      if (at >= end || at + other.width / 8 <= start) return;
      if (
        arg || at !== start || slot.base !== other.base ||
        other.width !== width ||
        !integer(t, width) || name && n !== name ||
        type && t && type.name !== t.name
      ) conflict = true;
      name = n;
      type ??= t;
    };
    for (const fact of fn.localVarFacts) {
      if (fact.storage.kind === "stack") {
        check(fact.storage, fact.name, fact.type, fact.kind === "arg");
      }
    }
    for (const v of [...fn.locals, ...fn.args]) {
      const other = stackSlotFromRef(v.ref, v.type.size, arch);
      if (other) check(other, v.name, v.type, fn.args.includes(v));
    }
    if (
      conflict ||
      name && (arch.isRegister(name) || fn.args.some((a) => a.name === name))
    ) continue;
    // A name shared with another storage location cannot identify a copy.
    if (
      name && (fn.locals.filter((v) => v.name === name).length > 1 ||
        fn.localVarFacts.filter((v) => v.name === name).length > 1)
    ) continue;
    // Displacements below the allocated frame may belong to a red
    // zone. Require host evidence before treating one as private.
    if (!name && start < sp) continue;
    const inferred = !name;
    if (!name) {
      const stem = "var_" + (slot.baseRole === "frame" ? "bp" : "sp") + "_" +
        Math.abs(slot.offset).toString(16) + "h";
      name = stem;
      for (let i = 2; reserved.has(name); i++) name = stem + "_" + i;
      reserved.add(name);
    }
    result.push({
      ...slot,
      width,
      name,
      type: type ?? TypeInfo.integer(width, false),
      inferred,
      copy,
    });
  }
  return result;
}

// Express SP and FP offsets relative to the incoming stack pointer. Keep
// tracking rejected ranges too, since they can overlap an eligible slot.
class Frame {
  sp = 0;
  fp?: number;
  restoring = false;
  readonly accesses = new Map<number, Access>();
  private started = false;
  private pointer: number;

  constructor(
    private arch: ArchModel,
    private snapshots: ReadonlyMap<number, Snapshot>,
  ) {
    this.pointer = arch.stackSlotSize() * 8;
  }

  private frameBase(reg: IRRegister) {
    return this.arch.isStackBase(reg.name) && reg.size === this.pointer &&
      !reg.temporary && !reg.entry && reg.readAt === undefined;
  }

  private adjust(
    dst: IRRegister,
    assign: AssignExpression,
    entry: boolean,
    terminal: boolean,
  ) {
    if (!this.frameBase(dst)) return false;
    const fp = this.arch.isFramePointer(dst.name);
    // A pop can restore FP through an instruction-local temporary.
    if (
      terminal && fp && assign.src instanceof RegisterExpression &&
      assign.src.register.temporary
    ) {
      this.restoring = true;
      return true;
    }
    const adjustment = constantAdjustment(assign.src);
    const base = adjustment?.base ?? assign.src;
    const amount = adjustment ? adjustment.offset : 0;
    if (
      !(base instanceof RegisterExpression) || !this.frameBase(base.register) ||
      !this.arch.isStackPointer(base.register.name) || amount === undefined ||
      !Number.isSafeInteger(this.sp + amount)
    ) return false;
    if (terminal && !fp && amount > 0 && this.sp + amount <= 0) {
      this.restoring = true;
      return true;
    }
    if (!entry || this.started || this.restoring) return false;
    if (fp && this.fp === undefined) this.fp = this.sp + amount;
    else if (!fp && amount < 0) this.sp += amount;
    else return false;
    return true;
  }

  private record(
    ref: IRMemoryRef,
    inst: IRInstruction,
    entry: boolean,
    kind: "save" | "store" | "load",
  ) {
    const slot = stackSlotFromMemoryRef(ref, this.arch);
    const width = slot?.width;
    if (
      this.restoring || !fixedStorage(ref) || !slot || !width ||
      !this.frameBase(ref.base) ||
      ref.address.bits !== this.pointer || ref.indexSignedBits !== undefined ||
      storageOffset(ref) !== BigInt(ref.offset) || ref.symbol
    ) return false;
    const stack = slot.baseRole === "stack";
    const origin = stack ? this.sp : this.fp;
    if (origin === undefined) return false;
    const start = origin + slot.offset, end = start + width / 8;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return false;
    }
    if (kind !== "save") this.started = true;
    const prior = this.accesses.get(start);
    if (!prior) {
      // A full entry store dominates all later blocks. Reads before
      // initialization and incoming argument storage are ineligible.
      const valid = entry && kind === "store" &&
        inst.opcode === IROpcode.Assign &&
        end <= 0 && [8, 16, 32, 64].includes(width) &&
        (stack ? slot.offset >= 0 && this.sp < 0 : slot.offset < 0) &&
        integer(ref.typeInfo, width);
      this.accesses.set(start, {
        slot,
        width,
        start,
        end,
        valid,
        type: ref.typeInfo,
        reads: false,
        copy: "invariant",
      });
      return true;
    }
    prior.end = Math.max(prior.end, end);
    prior.valid &&= prior.width === width && prior.slot.base === slot.base &&
      integer(ref.typeInfo, width) &&
      (!prior.type || !ref.typeInfo || prior.type.name === ref.typeInfo.name);
    prior.type ??= ref.typeInfo;
    if (kind !== "load") {
      if (prior.copy === "invariant") {
        prior.copy = entry && prior.reads ? "initial" : undefined;
      }
    } else {
      prior.reads = true;
      if (prior.valid && prior.copy === "invariant") {
        const snapshot = snapshotBefore(this.snapshots, inst);
        if (
          !snapshot ||
          !snapshotWords(
            snapshot,
            (base) => this.arch.sameRegister(base, ref.base.name),
            width,
          ).has(slot.offset)
        ) {
          prior.copy = undefined;
        }
      }
    }
    return true;
  }

  visit(inst: IRInstruction, entry: boolean, terminal: boolean) {
    const effects = instructionExprs(inst);
    if (
      inst.isCall() || inst.tailCall || inst.syscallClobbers ||
      inst.sampledCallee ||
      inst.unlifted?.length ||
      inst.sourceStatement !== undefined ||
      inst.stackLocalWrite !== undefined ||
      inst.opcode === IROpcode.Trap || instructionHasStateBarrier(inst) ||
      (!effects.length && !inst.isJump() && !inst.isReturn() &&
        inst.opcode !== IROpcode.Nop)
    ) return false;
    const refs: IRMemoryRef[] = [];
    for (const effect of effects) {
      const assign = effect instanceof AssignExpression ? effect : undefined;
      const dst = assign && storageOf(assign.dst);
      if (assign && !dst) return false;
      if (dst instanceof IRRegister && this.arch.isStackBase(dst.name)) {
        if (!assign || !this.adjust(dst, assign, entry, terminal)) return false;
        continue;
      }
      const store = dst instanceof IRMemoryRef;
      if (store && assign) {
        // Keep the frame save in the overlap check. Other stores of an
        // address, read-modify-write effects and indirect copies bail out.
        if (
          !(assign.src instanceof RegisterExpression ||
            assign.src instanceof ConstantExpression)
        ) return false;
        const save = entry && !this.started && this.fp === undefined &&
          this.arch.isStackPointer(dst.base?.name) &&
          assign.src instanceof RegisterExpression &&
          this.arch.isFramePointer(assign.src.register.name);
        if (!this.record(dst, inst, entry, save ? "save" : "store")) {
          return false;
        }
        refs.push(dst);
        if (save) continue;
      }
      // A stack register anywhere outside a fixed address or the verified
      // setup/restore above may expose the frame to an unknown alias.
      if (
        someIRExpression(effect, (node, write) => {
          if (node instanceof RegisterExpression) {
            return this.arch.isStackBase(node.register.name);
          }
          const ref = memoryReference(node);
          if (ref) {
            if (write) return ref !== dst;
            refs.push(ref);
            return !this.record(ref, inst, entry, "load");
          }
          if (node instanceof AssignExpression && node !== effect) {
            const target = storageOf(node.dst);
            return !(target instanceof IRRegister &&
              this.arch.isProgramCounter(target.name));
          }
          return node instanceof UnaryOpExpression && node.op === "&" ||
            node instanceof SourceValueExpression ||
            node instanceof ConversionExpression ||
            node instanceof OpaqueValueExpression ||
            node instanceof UnknownValueExpression ||
            node instanceof ConditionalEffectExpression && !inst.isJump() ||
            (node instanceof BinaryOpExpression ||
                node instanceof UnaryOpExpression) && !!node.floating ||
            node instanceof ConstantExpression &&
              (node.constant.doubleValue !== undefined ||
                !integer(node.constant.typeInfo, node.constant.size));
        })
      ) return false;
      if (refs.length && assign) {
        const reg = store && assign.src instanceof RegisterExpression
          ? assign.src.register
          : dst;
        if (
          reg instanceof IRRegister && (!integer(reg.typeInfo, reg.size) ||
            !reg.temporary && !this.arch.isZeroRegister(reg.name) &&
              this.arch.registerBank(reg.name) !== "gpr" &&
              !this.arch.isFlagRegister(reg.name))
        ) return false;
      }
    }
    if ((inst.opType === "store" || inst.opType === "load") && !refs.length) {
      return false;
    }
    if (
      inst.flagResult && someIRExpression(inst.flagResult, (node) => {
        if (node instanceof RegisterExpression) {
          return this.arch.isStackBase(node.register.name);
        }
        const ref = memoryReference(node);
        return !!ref && !refs.includes(ref);
      })
    ) return false;
    // Decoded operands can omit the width. Never ignore an access
    // described by operands alone, including address formation.
    return inst.operands.every((op) =>
      !(op instanceof IRMemoryRef) ||
      fixedStorage(op) && refs.some((ref) =>
          ref.offset === op.offset && ref.base?.name === op.base.name &&
          (op.size === undefined ||
            storageBitWidth(ref) === storageBitWidth(op))
        )
    );
  }
}
