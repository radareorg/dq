import {
  type Snapshot,
  snapshotBefore,
  snapshotWords,
} from "./DefinitionState.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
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
  type PrivateFrame,
  storageBitWidth,
  storageOf,
  storageOffset,
} from "../ir/Storage.ts";
import { stackSlotFromMemoryRef, type StackSlotId } from "../ir/StackSlotId.ts";
import type { AnalyzedSignature } from "../r2/RadareInterface.ts";
import { typeShape } from "../types/CTypeParser.ts";

interface Access {
  slot: StackSlotId;
  width: number;
  start: number;
  end: number;
  type?: TypeInfo;
  reads: boolean;
  copy: "invariant" | "initial" | undefined;
  valid: boolean;
}

export function integerSlotType(type: TypeInfo | undefined, width: number) {
  if (!type) return true;
  const shape = typeShape(type);
  return type.size === width && !type.isPointer && !type.isArray &&
    !shape?.pointerDepth &&
    !shape?.arraySuffix &&
    shape?.scalar?.category === "integer" && shape.scalar.bits === width &&
    !/\b(?:volatile|_Atomic)\b/.test(type.name);
}

// Express SP and FP offsets relative to the incoming stack pointer. Keep
// tracking rejected ranges too, since they can overlap an eligible slot.
export class PrivateFrameAnalysis {
  privateStart = Number.NEGATIVE_INFINITY;
  spName?: string;
  fpName?: string;
  sp = 0;
  fp?: number;
  restoring = false;
  released = 0;
  private readonly saves = new Map<number, { name: string; width: number }>();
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
    if (
      terminal && !fp && amount > 0 && this.sp + this.released + amount <= 0
    ) {
      this.released += amount;
      this.restoring = true;
      return true;
    }
    if (!entry || this.started || this.restoring) return false;
    if (
      this.spName && !this.arch.sameRegister(this.spName, base.register.name)
    ) return false;
    this.spName = base.register.name;
    if (fp && this.fp === undefined) {
      this.fp = this.sp + amount;
      this.fpName = dst.name;
    } else if (
      !fp && amount < 0 && this.arch.sameRegister(dst.name, this.spName)
    ) this.sp += amount;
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
      !fixedStorage(ref) || !slot || !width ||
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
    // After SP moves back up, only a reload of a saved register can
    // still be accounted for. It cannot be a new scalar candidate.
    if (this.restoring) {
      return stack && kind === "load" &&
        this.saves.get(start + this.released)?.width === width;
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
        integerSlotType(ref.typeInfo, width);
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
      integerSlotType(ref.typeInfo, width) &&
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
      inst.tailCall || inst.syscallClobbers ||
      inst.sampledCallee ||
      inst.unlifted?.length ||
      inst.sourceStatement !== undefined ||
      inst.stackLocalWrite !== undefined ||
      inst.opcode === IROpcode.Trap || instructionHasStateBarrier(inst) ||
      (!effects.length && !inst.isJump() && !inst.isReturn() &&
        !inst.isCall() &&
        inst.opcode !== IROpcode.Nop)
    ) return false;
    if (inst.isCall()) {
      const f = inst.privateFrame;
      if (
        !entry || this.restoring || !f || f.sp !== this.spName ||
        f.bytes !== -this.sp ||
        f.bits !== this.pointer || f.fp?.name !== this.fpName ||
        (f.fp && f.fp.offset !== this.fp! - this.sp) ||
        !this.arch.isPreservedByCall(inst, f.sp) ||
        (f.fp && !this.arch.isPreservedByCall(inst, f.fp.name))
      ) return false;
      this.started = true;
      this.privateStart = Math.max(this.privateStart, this.sp + f.reserved);
      return true;
    }
    const refs: IRMemoryRef[] = [];
    for (const effect of effects) {
      const assign = effect instanceof AssignExpression ? effect : undefined;
      const dst = assign && storageOf(assign.dst);
      if (assign && !dst) return false;
      // A paired restore can load FP directly rather than through a pop
      // temporary. Verify the saved register and its exact stack range.
      if (
        terminal && assign && dst instanceof IRRegister &&
        this.arch.isFramePointer(dst.name)
      ) {
        const ref = memoryReference(assign.src);
        if (ref) {
          const saved = this.saves.get(this.sp + this.released + ref.offset);
          if (
            !saved || saved.width !== dst.size ||
            !this.arch.sameRegister(saved.name, dst.name) ||
            !this.arch.isStackPointer(ref.base?.name) ||
            storageBitWidth(ref) !== saved.width ||
            !this.record(ref, inst, entry, "load")
          ) return false;
          refs.push(ref);
          this.restoring = true;
          continue;
        }
      }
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
          (this.arch.isFramePointer(assign.src.register.name) ||
            this.arch.isLinkRegister(assign.src.register.name));
        if (!this.record(dst, inst, entry, save ? "save" : "store")) {
          return false;
        }
        refs.push(dst);
        if (save && assign.src instanceof RegisterExpression) {
          this.saves.set(this.sp + dst.offset, {
            name: assign.src.register.name,
            width: storageBitWidth(dst)!,
          });
          continue;
        }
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
                !integerSlotType(node.constant.typeInfo, node.constant.size));
        })
      ) return false;
      if (refs.length && assign) {
        const reg = store && assign.src instanceof RegisterExpression
          ? assign.src.register
          : dst;
        if (
          reg instanceof IRRegister &&
          (!integerSlotType(reg.typeInfo, reg.size) ||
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

type Signature = (addr: number) => AnalyzedSignature | null | undefined;

// Only known register placements can exclude outgoing stack arguments.
// Keep any mandatory argument home area outside the private interval.
function reservedBytes(
  inst: IRInstruction,
  arch: ArchModel,
  signature: Signature,
) {
  const summary = inst.callSummary;
  if (
    !summary || summary.variadic !== false || summary.attributes.interrupt ||
    summary.attributes.variadic ||
    summary.doesNotReturn || inst.conditionalCall || inst.tailCall ||
    inst.explicitCallArgs ||
    inst.operands.some((op) =>
      op instanceof IRRegister || op instanceof IRMemoryRef
    ) ||
    inst.callTargetAddr === undefined || summary.address !== inst.callTargetAddr
  ) return;
  const sig = signature(inst.callTargetAddr);
  if (
    !sig?.reflowExactSignature || sig.reflowInferredSignature ||
    sig.goSignature || sig.noreturn || !sig.args || sig.argc !== sig.args.length
  ) return;
  return arch.registerCallReservedBytes(inst, sig.args);
}

// A hardware push of the return address is undone on return. Admit only
// the exact SP decrement, return-address store and direct PC transfer.
function callEffects(
  inst: IRInstruction,
  arch: ArchModel,
  sp: string,
  bits: number,
) {
  const effects = instructionExprs(inst);
  const pointer = (e: unknown) =>
    e instanceof RegisterExpression && e.register.name === sp &&
    e.register.size === bits;
  const control = (e: unknown) =>
    e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
    e.src instanceof ConstantExpression &&
    (arch.isProgramCounter(e.dst.register.name) &&
        Number(e.src.constant.value) === inst.callTargetAddr ||
      arch.isLinkRegister(e.dst.register.name) &&
        Number(e.src.constant.value) === inst.endAddr);
  if (effects.every(control)) return false;
  const [dec, store, pc] = effects;
  if (
    effects.length !== 3 || !(dec instanceof AssignExpression) ||
    !pointer(dec.dst) ||
    !(store instanceof AssignExpression) ||
    !(store.src instanceof ConstantExpression) ||
    Number(store.src.constant.value) !== inst.endAddr || !control(pc) ||
    !(pc instanceof AssignExpression && pc.dst instanceof RegisterExpression &&
      arch.isProgramCounter(pc.dst.register.name))
  ) return;
  const adjust = constantAdjustment(dec.src), ref = memoryReference(store.dst);
  if (
    adjust?.offset === -bits / 8 && pointer(adjust.base) && ref &&
    fixedStorage(ref) &&
    ref.base.name === sp && ref.base.size === bits &&
    ref.address.bits === bits &&
    ref.offset === 0 && storageBitWidth(ref) === bits
  ) return true;
}

/** Only an unbranched entry prefix has one known allocation and no
 * alternative path on which a pointer to a local could have escaped. */
export function markPrivateFrame(
  entry: IRBasicBlock | undefined,
  arch: ArchModel,
  signature: Signature,
) {
  if (!entry) return;
  let last = -1;
  for (const [index, inst] of entry.instructions.entries()) {
    if (inst.isCall()) {
      delete inst.privateFrame;
      last = index;
    }
  }
  if (entry.predecessors.size || last < 0) return;
  const frame = new PrivateFrameAnalysis(arch, new Map());
  const bits = arch.stackSlotSize() * 8;
  if (bits !== 32 && bits !== 64) return;
  for (let i = 0; i <= last; i++) {
    const inst = entry.instructions[i];
    if (
      inst.isJump() || inst.isReturn() || inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) return;
    if (inst.isCall()) {
      const sp = frame.spName, bytes = -frame.sp;
      if (
        !sp || !frame.accesses.size || bytes <= 0 || bytes >= 2 ** (bits - 1) ||
        bytes % (bits / 8) ||
        !arch.isPreservedByCall(inst, sp) ||
        frame.fpName && !arch.isPreservedByCall(inst, frame.fpName)
      ) return;
      const pushesReturn = callEffects(inst, arch, sp, bits);
      if (pushesReturn === undefined) return;
      const reserved = reservedBytes(inst, arch, signature);
      if (
        reserved === undefined || !Number.isSafeInteger(reserved) ||
        reserved < 0 || reserved >= bytes
      ) return;
      const proof: PrivateFrame = { sp, bits, bytes, reserved, pushesReturn };
      if (frame.fpName && frame.fp !== undefined) {
        proof.fp = { name: frame.fpName, offset: frame.fp - frame.sp };
      }
      inst.privateFrame = proof;
    }
    if (!frame.visit(inst, true, false)) {
      delete inst.privateFrame;
      return;
    }
  }
}
