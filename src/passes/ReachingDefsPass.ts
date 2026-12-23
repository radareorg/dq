// src/passes/ReachingDefsPass.ts
// Iterative intra-procedural dataflow pass computing reaching definitions/value-tracking
// for registers and simple stack memory slots. Produces a snapshot mapping for each
// instruction address representing the incoming values (register->IRExpression, mem->IRExpression)

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  expressionHasHardwareRead,
  instructionExprs,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  someIRExpression,
  SourceValueExpression,
  storeFromOperands,
  storeReference,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";
import {
  fixedStorage,
  mayAlias,
  privateSpill,
  registerSlice,
  sameMemoryAddress,
  sameStorage,
  storageBitWidth,
  storageOffset,
} from "../ir/Storage.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

import {
  type Definition,
  type Definitions,
  instructionSnapshot,
  InstructionSnapshots,
  type Memory,
  replayDefinitions,
  type Slot,
  type Snapshot,
  type State,
} from "./DefinitionState.ts";
export { type Snapshot, visitSnapshotValues } from "./DefinitionState.ts";

/** Freeze only the changed operands, retaining machine facts and producer identity. */
function copyWith<T extends IRExpression | IRMemoryRef | IRRegister>(
  node: T,
  changes: Partial<T>,
): T {
  return Object.assign(
    Object.create(Object.getPrototypeOf(node)),
    node,
    changes,
  );
}

function mergeMaps<K>(
  maps: Map<K, Definition>[],
  missing?: (key: K, map: Map<K, Definition>) => IRExpression | undefined,
): Map<K, Definition> {
  if (maps.length === 1) return maps[0];
  const result = new Map<K, Definition>();
  const keys = new Set<K>();
  for (const map of maps) for (const key of map.keys()) keys.add(key);
  for (const key of keys) {
    const read = (map: Map<K, Definition>) =>
      map.has(key) ? map.get(key) : missing?.(key, map);
    const first = read(maps[0]);
    let value = first ?? null;
    for (let i = 1; i < maps.length; i++) {
      if (!sameIRValue(first, read(maps[i]))) {
        value = null;
        break;
      }
    }
    result.set(key, value);
  }
  return result;
}

function invalidateIf<K>(
  values: Map<K, Definition>,
  stale: (expr: Definition) => boolean,
) {
  for (const [key, value] of values) {
    if (stale(value)) values.set(key, null);
  }
}

// A saved register keeps its bits, but rereading the underlying memory
// after an unknown writer would observe a different point in time.
function invalidateMemory(
  regs: Definitions,
  mem: Memory,
  keep?: (slot: Slot, value: Definition) => boolean,
) {
  invalidateIf(
    regs,
    (expr) =>
      !!expr &&
      someIRExpression(expr, (node) => node instanceof MemoryExpression),
  );
  for (const [slot, value] of mem) {
    if (!keep?.(slot, value)) {
      mem.set(slot, null);
    }
  }
}

function sameMap<K>(
  left: Map<K, Definition>,
  right: Map<K, Definition>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, value] of right) {
    if (!sameIRValue(left.get(key), value)) return false;
  }
  return true;
}

/** Map entry recording that a call clobbered caller-saved registers. */
const CALL_CLOBBER_KEY = " call-clobber";
/** Opaque effects can replace even previously unseen callee-saved registers. */
const OPAQUE_CLOBBER_KEY = " opaque-clobber";

/** Public entry-value query; ABI adapters must not depend on private sentinel keys. */
export function holdsEntryRegister(
  regs: ReadonlyMap<string, IRExpression | null> | undefined,
  name: string,
  arch: ArchModel,
): boolean {
  return !!regs && !regs.has(OPAQUE_CLOBBER_KEY) &&
    regs.get(arch.canonicalRegister(name) ?? name) === undefined &&
    (!regs.has(CALL_CLOBBER_KEY) || arch.isPreservedAcrossCalls(name));
}

export class ReachingDefsPass {
  private callsPreserveRegisters = false;
  private nativeRegisterViews = true;
  private registerKeys = new Map<string, ReadonlySet<string>>();
  private slots = new Map<bigint, Slot[]>();

  constructor(
    private arch: ArchModel = ArchModel.fromRegisterProfile(),
    private includeLinkRegisters = false,
  ) {}

  private isTrackedRegister(name: string): boolean {
    return this.arch.isGeneralPurposeRegister(name) ||
      this.includeLinkRegisters && this.arch.isLinkRegister(name);
  }

  // Facts describe the complete physical value under its widest alias.
  // Every write must define that value; narrower reads truncate it.
  private rk(name: string): string {
    return this.arch.canonicalRegister(name) ?? name;
  }

  private overlappingKeys(name: string): ReadonlySet<string> {
    const cached = this.registerKeys.get(name);
    if (cached) return cached;
    const keys = new Set<string>();
    if (this.nativeRegisterViews) {
      for (const view of this.arch.overlappingRegisters(name)) {
        keys.add(this.rk(view));
      }
    } else keys.add(this.rk(name));
    this.registerKeys.set(name, keys);
    return keys;
  }

  private invalidateRegister(
    name: string,
    regs: Definitions,
  ): void {
    for (const key of this.overlappingKeys(name)) regs.set(key, null);
  }

  private writeRegister(
    dst: IRRegister,
    value: IRExpression,
    regs: Definitions,
  ): void {
    const key = this.rk(dst.name);
    if (!this.nativeRegisterViews) {
      // VM slots carry semantic references, wide values and floats even
      // when the interpreter's register profile describes 32-bit slots.
      regs.set(key, value);
      return;
    }
    const width = this.arch.registerBitWidth(dst.name);
    const canonicalWidth = this.arch.registerBitWidth(key);
    const previous = regs.get(key);
    this.invalidateRegister(dst.name, regs);
    if (!this.arch.registerWriteDefines(dst.name, key)) {
      // Merge only when both the untouched bits and the new view are known.
      const old = previous instanceof ConstantExpression
        ? exactInteger(previous.constant.value)
        : undefined;
      const part = value instanceof ConstantExpression
        ? exactInteger(value.constant.value)
        : undefined;
      const update = registerSlice(this.arch, dst.name, key);
      if (old !== undefined && part !== undefined && update) {
        const { keep, mask, shift } = update;
        const merged = (old & keep) | ((part & mask) << shift);
        regs.set(
          key,
          this.valueAtWidth(
            new ConstantExpression(new IRConstant(merged, canonicalWidth)),
            canonicalWidth,
          ),
        );
        return;
      }
      regs.set(key, null);
      return;
    }
    // A copied narrow source is an unsigned register view even when its
    // source-language parameter is signed. Widen its actual bits, not the
    // signed spelling a later consumer might give the parameter.
    if (value instanceof RegisterExpression) {
      const sourceWidth = this.arch.registerBitWidth(value.register.name);
      if (sourceWidth < canonicalWidth) {
        const unsignedSource = this.valueAtWidth(
          value,
          sourceWidth,
          canonicalWidth,
        );
        if (!unsignedSource) return;
        value = unsignedSource;
      }
    }
    regs.set(
      key,
      width < canonicalWidth || width < 64 ||
        value instanceof ConstantExpression
        ? this.valueAtWidth(
          value,
          width,
          canonicalWidth,
          width === canonicalWidth && width >= 64,
        )
        : value,
    );
  }

  private valueAtWidth(
    value: IRExpression,
    width: number,
    resultWidth = width,
    preserveNegative = false,
  ): IRExpression | null {
    if (!Number.isSafeInteger(width) || width <= 0) return null;
    if (value instanceof ConstantExpression) {
      const integer = exactInteger(value.constant.value);
      if (integer === undefined) return null;
      const narrowed = preserveNegative && integer < 0n
        ? BigInt.asIntN(width, integer)
        : BigInt.asUintN(width, integer);
      const safe = narrowed >= BigInt(Number.MIN_SAFE_INTEGER) &&
        narrowed <= BigInt(Number.MAX_SAFE_INTEGER);
      const unchanged = narrowed === integer;
      const normalized = safe ? Number(narrowed) : narrowed;
      const constant = new IRConstant(normalized, resultWidth);
      constant.integerFormat = value.constant.integerFormat;
      if (unchanged) {
        Object.assign(constant, value.constant, {
          value: normalized,
          size: resultWidth,
        });
      }
      return new ConstantExpression(constant);
    }
    const mask = (1n << BigInt(width)) - 1n;
    if (
      value instanceof BinaryOpExpression && value.op === BinaryOperator.And &&
      value.right instanceof ConstantExpression &&
      exactInteger(value.right.constant.value) === mask
    ) return value;
    const safeMask = mask <= BigInt(Number.MAX_SAFE_INTEGER);
    return new BinaryOpExpression(
      BinaryOperator.And,
      value,
      new ConstantExpression(
        new IRConstant(safeMask ? Number(mask) : mask, resultWidth),
      ),
    );
  }

  analyze(
    fn: IRFunction,
    blockExits?: Map<number, Snapshot>,
  ): Map<number, Snapshot> {
    this.callsPreserveRegisters = fn.callsPreserveRegisters === true;
    this.nativeRegisterViews = !this.callsPreserveRegisters && !fn.javascriptVm;
    this.registerKeys.clear();
    this.slots.clear();
    // Build block list in address order
    const blocks = Array.from(fn.basicBlocks.values()).sort((a, b) =>
      a.addr - b.addr
    );

    // IN and OUT maps per block: reg->IRExpression|null, mem->IRExpression|null
    const inMap = new Map<number, State>();
    const outMap = new Map<number, State>();
    const dependents = new Map<number, number[]>();
    const opaque: Definitions = new Map([[OPAQUE_CLOBBER_KEY, null]]);
    const empty: State = { regs: new Map(), mem: new Map() };

    for (const bb of blocks) {
      inMap.set(bb.addr, empty);
      outMap.set(bb.addr, { regs: new Map(), mem: new Map() });
      for (const pred of bb.predecessors) {
        const users = dependents.get(pred.addr);
        if (users) users.push(bb.addr);
        else dependents.set(pred.addr, [bb.addr]);
      }
    }

    // iterate until fixed point
    // Optimistic initialization: OUT maps of blocks that have not been
    // simulated yet carry no information, so they must not participate in
    // merges. Without this, a loop backedge's initially-empty OUT map would
    // pessimistically invalidate loop-invariant values coming from the
    // preheader.
    const processed = new Set<number>();
    const dirty = new Set(outMap.keys());
    // Bound actual transfers, not the number of sweeps through the layout.
    // A long acyclic arm can have every successor at a lower address.
    let budget = 50 * blocks.length;
    while (dirty.size && budget >= dirty.size) {
      const batch = [...dirty];
      budget -= batch.length;
      for (const address of batch) {
        dirty.delete(address);
        const bb = fn.basicBlocks.get(address)!;
        const predMapsRegs: Definitions[] = [];
        const predMapsMem: Memory[] = [];
        for (const pred of bb.predecessors) {
          // A predecessor outside this graph will never publish an OUT.
          // Unlike a pending backedge, it can invalidate every incoming fact.
          const state = outMap.get(pred.addr);
          if (state && !processed.has(pred.addr)) continue;
          predMapsRegs.push(state?.regs ?? opaque);
          predMapsMem.push(state?.mem ?? empty.mem);
        }
        // The initial invocation also reaches entry, independently of backedges.
        if (!predMapsRegs.length || bb.addr === fn.addr) {
          predMapsRegs.push(empty.regs);
          predMapsMem.push(empty.mem);
        }
        const inRegs = mergeMaps(
          predMapsRegs,
          (key, map) => this.implicitEntryValue(key, map),
        );
        const inMem = mergeMaps(predMapsMem);

        const prevIn = inMap.get(bb.addr)!;
        const inChanged = !sameMap(prevIn.regs, inRegs) ||
          !sameMap(prevIn.mem, inMem);
        if (inChanged) {
          inMap.set(bb.addr, { regs: inRegs, mem: inMem });
        }

        // simulate block sequentially to compute OUT
        const regs = new Map(inRegs);
        const mem = new Map(inMem);
        for (const inst of bb.instructions) {
          this.applyInstruction(inst, regs, mem);
        }

        const prevOut = outMap.get(bb.addr)!;
        const outChanged = !sameMap(prevOut.regs, regs) ||
          !sameMap(prevOut.mem, mem);
        if (outChanged) {
          outMap.set(bb.addr, { regs: regs, mem: mem });
        }
        // Even an empty first result changes the predecessor set of a merge.
        if (outChanged || !processed.has(bb.addr)) {
          for (const user of dependents.get(bb.addr) ?? []) dirty.add(user);
        }
        processed.add(bb.addr);
      }
    }

    // Never replay a provisional value as a proven input if a cycle used
    // the whole budget. Only descendants of pending blocks can be stale.
    for (const address of dirty) {
      for (const user of dependents.get(address) ?? []) dirty.add(user);
      const state = inMap.get(address)!;
      const regs = new Map(state.regs), mem = new Map(state.mem);
      this.invalidateState(regs, mem);
      inMap.set(address, { regs, mem });
    }

    // Now produce instruction-level snapshots: for each block, simulate again and record snapshot before each inst.addr
    const snapshots = new InstructionSnapshots();
    for (const bb of blocks) {
      const inState = inMap.get(bb.addr)!;
      const regs = replayDefinitions(inState.regs);
      const mem = replayDefinitions(inState.mem);
      for (const inst of bb.instructions) {
        snapshots.record(
          inst,
          instructionSnapshot(regs.capture(), mem.capture()),
        );
        this.markEntryReads(inst, regs);
        this.applyInstruction(inst, regs, mem);
      }
    }

    if (blockExits && !dirty.size) {
      for (const [address, state] of outMap) {
        blockExits.set(address, instructionSnapshot(state.regs, state.mem));
      }
    }
    return snapshots;
  }

  /**
   * A path that never defines a register still carries its entry value.
   * Spell that value explicitly while merging so a path restoring the entry
   * value (x21 = x0; call; x0 = x21) agrees with one that never touched it.
   */
  private implicitEntryValue(
    key: string,
    regs: Definitions,
  ): IRExpression | undefined {
    if (key.startsWith(" ") || !this.isTrackedRegister(key)) return undefined;
    if (!this.holdsEntryValue(key, regs)) return undefined;
    return new RegisterExpression(
      this.entryRead(new IRRegister(key, this.arch.registerBitWidth(key))),
    );
  }

  /** The register still holds its entry value, implicitly or restored. */
  private carriesEntryValue(
    name: string,
    regs: Definitions,
  ): boolean {
    if (this.holdsEntryValue(name, regs)) return true;
    const known = regs.get(this.rk(name));
    return known instanceof RegisterExpression && !!known.register.entry &&
      this.rk(known.register.name) === this.rk(name) &&
      this.arch.registerBitWidth(known.register.name) ===
        this.arch.registerBitWidth(this.rk(name));
  }

  /**
   * Reads of a register no definition reaches are the function-entry value;
   * tag them in the instruction's own expressions so every consumer (not
   * only call-site snapshots) can name the parameter living there.
   */
  private markEntryReads(
    inst: IRInstruction,
    regs: Definitions,
  ): void {
    // Effects of one instruction apply in order: a register an earlier
    // effect wrote ("rcx,rdx,=" ahead of the imul reading rdx) is no
    // longer the entry value for the later ones.
    const writtenHere = new Set<string>();
    const isEntry = (reg: IRRegister): boolean =>
      !reg.entry && this.isTrackedRegister(reg.name) &&
      !writtenHere.has(this.rk(reg.name)) &&
      this.carriesEntryValue(reg.name, regs);
    const mark = (expr: IRExpression | undefined): IRExpression | undefined => {
      if (!expr) return expr;
      if (expr instanceof RegisterExpression) {
        return isEntry(expr.register)
          ? copyWith(expr, { register: this.entryRead(expr.register) })
          : expr;
      }
      if (expr instanceof AssignExpression) {
        expr.src = mark(expr.src)!;
        if (expr.dst instanceof MemoryExpression) mark(expr.dst);
        return expr;
      }
      if (expr instanceof BinaryOpExpression) {
        expr.left = mark(expr.left)!;
        expr.right = mark(expr.right)!;
      } else if (expr instanceof UnaryOpExpression) {
        expr.operand = mark(expr.operand)!;
      } else if (expr instanceof ConditionalExpression) {
        expr.condition = mark(expr.condition)!;
        expr.whenTrue = mark(expr.whenTrue)!;
        expr.whenFalse = mark(expr.whenFalse)!;
      } else if (expr instanceof ConditionalEffectExpression) {
        expr.condition = mark(expr.condition)!;
        for (const arm of [expr.whenTrue, expr.whenFalse]) {
          for (let i = 0; i < arm.length; i++) arm[i] = mark(arm[i])!;
        }
      } else if (expr instanceof MemoryExpression) {
        const mr = expr.memref;
        if (mr.base && isEntry(mr.base)) {
          mr.base = this.entryRead(mr.base);
        }
        if (mr.index && isEntry(mr.index)) {
          mr.index = this.entryRead(mr.index);
        }
      }
      return expr;
    };
    const noteWrites = (effect: IRExpression): void => {
      if (
        effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression
      ) {
        for (const key of this.overlappingKeys(effect.dst.register.name)) {
          writtenHere.add(key);
        }
      } else if (effect instanceof ConditionalEffectExpression) {
        for (const arm of [...effect.whenTrue, ...effect.whenFalse]) {
          noteWrites(arm);
        }
      }
    };
    for (const effect of instructionExprs(inst)) {
      mark(effect);
      noteWrites(effect);
    }
  }

  private applyInstruction(
    inst: IRInstruction,
    regs: Definitions,
    mem: Memory,
  ): void {
    if (inst.syscallClobbers) {
      for (const reg of inst.syscallClobbers) {
        this.invalidateRegister(reg, regs);
      }
      invalidateMemory(regs, mem);
      return;
    }
    this.applyCallClobbers(inst, regs, mem);
    if (inst.isCall() && inst.privateFrame?.pushesReturn) return;
    const select = inst.opcode === IROpcode.Cmov;
    const lifted = instructionExprs(inst);
    this.applyEffects(
      inst,
      lifted.length ? lifted : this.operandAssignments(inst),
      regs,
      mem,
      select,
    );
    // Operand-only selects may omit the source or have only flag effects.
    if (select) {
      const dst = inst.operands[0];
      if (dst instanceof IRRegister) {
        this.forgetBase(dst.name, mem);
        this.invalidateRegister(dst.name, regs);
      } else if (dst instanceof IRMemoryRef && !lifted.length) {
        this.recordStore(dst, null, regs, mem);
      }
    }
  }

  /** Consume each lifted effect in order. A conditional slot makes only
   * its own writes uncertain. Packet input capture precedes these effects. */
  private applyEffects(
    inst: IRInstruction,
    effects: readonly IRExpression[],
    regs: Definitions,
    mem: Memory,
    conditional: boolean,
  ): void {
    for (const e of effects) {
      if (e instanceof UnknownEffectExpression) {
        this.invalidateState(regs, mem);
      } else if (e instanceof SystemEffectExpression) {
        this.applySystemEffect(e, regs, mem);
      } else if (e instanceof ConditionalEffectExpression) {
        this.applyEffects(inst, e.whenTrue, regs, mem, true);
        this.applyEffects(inst, e.whenFalse, regs, mem, true);
      } else if (e instanceof AssignExpression) {
        const dst = e.dst;
        const src = conditional
          ? null
          : this.resolveKnownRegisters(e.src, regs, inst.addr);
        if (dst instanceof RegisterExpression) {
          this.forgetBase(dst.register.name, mem);
          if (!src || expressionHasHardwareRead(src)) {
            this.invalidateRegister(dst.register.name, regs);
          } else this.writeRegister(dst.register, src, regs);
        } else {
          this.recordStore(storeReference(inst, e), src, regs, mem);
        }
      }
    }
  }

  private forgetBase(name: string, mem: Memory): void {
    if (!mem.size) return;
    const written = this.overlappingKeys(name);
    for (const slot of mem.keys()) {
      if (written.has(this.rk(slot.base.name))) mem.delete(slot);
    }
  }

  /** Intern fixed addresses per function so predecessor maps share keys. */
  private memorySlot(ref: IRMemoryRef): Slot | undefined {
    if (
      !fixedStorage(ref)
    ) return;
    const offset = storageOffset(ref);
    if (offset === undefined) return;
    if (ref.size !== undefined && !storageBitWidth(ref)) return;
    const bucket = this.slots.get(offset) ?? [];
    for (const slot of bucket) {
      if (
        sameStorage(slot, ref, this.arch) ||
        (slot.size === undefined && ref.size === undefined &&
          sameMemoryAddress(slot, ref))
      ) return slot;
    }
    // Replay tags entry reads and later passes may rewrite the operand.
    // Keep the address measured at the store independent of those changes.
    const slot = copyWith(ref, {
      base: copyWith(ref.base, {}),
      address: { ...ref.address },
    });
    bucket.push(slot);
    this.slots.set(offset, bucket);
    return slot;
  }

  private recordStore(
    ref: IRMemoryRef | undefined,
    value: IRExpression | null,
    regs: Definitions,
    mem: Memory,
  ): void {
    if (!ref) return;
    // The value remains in its register, but the old load is no longer
    // a valid expression for it after a possible overwrite.
    const stale = (expr: Definition) => {
      if (
        !expr || expr instanceof ConstantExpression ||
        expr instanceof RegisterExpression
      ) return false;
      return someIRExpression(expr, (node) => {
        if (!(node instanceof MemoryExpression)) return false;
        const read = node.memref;
        // A dynamic index can overlap. Aliasing through other pointers
        // still needs to be checked at the point of use.
        return (read.base === ref.base ||
          this.arch.sameRegister(read.base?.name, ref.base?.name)) &&
          mayAlias(read, ref, this.arch);
      });
    };
    invalidateIf(regs, stale);
    invalidateIf(mem, stale);
    const target = this.memorySlot(ref);
    for (const slot of mem.keys()) {
      if (slot !== target && mayAlias(slot, ref, this.arch)) mem.delete(slot);
    }
    if (target) mem.set(target, stale(value) ? null : value);
  }

  private operandAssignments(inst: IRInstruction): IRExpression[] {
    const store = storeFromOperands(inst);
    if (store) return [store];
    if (inst.opcode !== IROpcode.Assign || inst.operands.length < 2) return [];
    const [dst, operand] = inst.operands;
    const name = dst && typeof dst === "object" && "name" in dst
      ? dst.name
      : undefined;
    let target: IRExpression;
    if (dst instanceof IRMemoryRef) {
      target = new MemoryExpression(dst);
    } else if (typeof name === "string" && this.isTrackedRegister(name)) {
      target = new RegisterExpression(
        dst instanceof IRRegister
          ? dst
          : new IRRegister(name, this.arch.registerBitWidth(name)),
      );
    } else return [];
    const value = operand instanceof IRRegister
      ? new RegisterExpression(operand)
      : operand instanceof IRMemoryRef
      ? new MemoryExpression(operand)
      : operand instanceof IRConstant
      ? new ConstantExpression(operand)
      : operand;
    return [new AssignExpression(target, value)];
  }

  /**
   * A call may write any register the ABI does not preserve. Without proof of
   * the callee's behavior, every caller-saved register value must die at the
   * call, including argument registers whose pre-call constants would
   * otherwise appear to survive into post-call uses (P0.4).
   *
   * A preserved pointer does not preserve its pointee. Outgoing argument
   * slots and escaped locals need the same proof as other memory.
   *
   * Explicit effects carried by the call instruction itself (a modeled
   * result assignment, a link-register write) are applied by the normal
   * handlers after this runs, so they survive the clobber.
   */
  private applyCallClobbers(
    inst: IRInstruction,
    regs: Definitions,
    mem: Memory,
  ): void {
    if (inst.opcode !== IROpcode.Call) return;
    const pure = inst.preservesMemoryOnCall();
    const preserved = (name: string) =>
      this.callsPreserveRegisters || this.arch.isPreservedByCall(inst, name);
    if (!pure) {
      invalidateMemory(
        regs,
        mem,
        (slot, value) =>
          preserved(slot.base.name) &&
          privateSpill(slot, inst.privateFrame, this.arch) &&
          (value instanceof ConstantExpression ||
            value instanceof RegisterExpression && !!value.register.entry),
      );
    } else if (!this.callsPreserveRegisters) {
      const staleLoad = (expr: Definition) =>
        !!expr &&
        someIRExpression(expr, (node) =>
          node instanceof MemoryExpression &&
          [node.memref.base, node.memref.index].some((r) =>
            r && !preserved(r.name)
          ));
      invalidateIf(regs, staleLoad);
      invalidateIf(mem, staleLoad);
      for (const slot of mem.keys()) {
        if (!preserved(slot.base.name)) mem.delete(slot);
      }
    }
    if (this.callsPreserveRegisters) return;
    if (inst.sourceResultNames?.length) {
      const writes = new Set(inst.sourceResultNames);
      const stale = (expr: Definition) =>
        !!expr &&
        someIRExpression(expr, (value) =>
          value instanceof SourceValueExpression &&
          value.sourceNames.some((name) =>
            writes.has(name)
          ));
      // Reentering a call in a loop replaces its result locals. Copies in
      // preserved registers/frame slots must keep their previous machine value.
      invalidateIf(regs, stale);
      invalidateIf(mem, stale);
    }
    const names = inst.preservedRegisters
      ? new Set([...regs.keys(), ...this.arch.getRegisterSizes().keys()])
      : regs.keys();
    for (const name of names) {
      if (!preserved(name)) regs.set(this.rk(name), null);
    }
    // Registers never written so far are absent from the map; after a call
    // the caller-saved ones no longer hold their entry value either.
    if (!inst.preservedRegisters) {
      regs.set(CALL_CLOBBER_KEY, null);
      // The marker covers the default ABI. Explicit outputs can also replace
      // previously unseen entry values in normally preserved registers.
      const storage = inst.callStorage;
      if (storage) {
        for (
          const name of [
            storage.returnRegister,
            storage.errorRegister,
            ...storage.returnRegisters ?? [],
          ]
        ) {
          if (name && this.arch.isPreservedAcrossCalls(name)) {
            this.invalidateRegister(name, regs);
          }
        }
      }
    }
  }

  /** No definition reaches the read and no call could have clobbered it. */
  private holdsEntryValue(
    name: string,
    regs: Definitions,
  ): boolean {
    return holdsEntryRegister(regs, name, this.arch);
  }

  private applySystemEffect(
    effect: SystemEffectExpression,
    regs: Definitions,
    mem: Memory,
  ): void {
    if (effect.clobbers === "all") {
      this.invalidateState(regs, mem);
      return;
    }
    for (const name of effect.clobbers) this.invalidateRegister(name, regs);
    invalidateMemory(regs, mem);
  }

  private invalidateState(
    regs: Definitions,
    mem: Memory,
  ): void {
    for (const name of regs.keys()) regs.set(name, null);
    regs.set(OPAQUE_CLOBBER_KEY, null);
    for (const slot of mem.keys()) mem.set(slot, null);
  }

  /**
   * Substitute definitions already known on entry to the instruction.
   * Values stored in `regs` are themselves frozen, so a substituted value is
   * deliberately not chased again through the current map.
   */
  private resolveKnownRegisters(
    expr: IRExpression,
    regs: Definitions,
    at?: number,
  ): IRExpression {
    if (expr instanceof RegisterExpression) {
      const known = regs.get(this.rk(expr.register.name));
      // An explicit capture is the value at the load, even after its
      // address or contents change. Inlining the load loses this distinction.
      if (expr.register.temporary && known instanceof MemoryExpression) {
        return expr;
      }
      if (known) {
        if (!this.nativeRegisterViews) return known;
        const width = this.arch.registerBitWidth(expr.register.name);
        const canonicalWidth = this.arch.registerBitWidth(
          this.rk(expr.register.name),
        );
        const lowView = this.arch.registerWriteDefines(
          expr.register.name,
          this.rk(expr.register.name),
        );
        const value = width < canonicalWidth
          ? lowView ? this.valueAtWidth(known, width) : null
          : known;
        if (value) return value;
      }
      const register = this.freezeRead(expr.register, regs, at);
      return register === expr.register ? expr : copyWith(expr, { register });
    }
    const resolve = (value: IRExpression) =>
      this.resolveKnownRegisters(value, regs, at);
    if (expr instanceof UnaryOpExpression) {
      return copyWith(expr, { operand: resolve(expr.operand) });
    }
    if (expr instanceof BinaryOpExpression) {
      return copyWith(expr, {
        left: resolve(expr.left),
        right: resolve(expr.right),
      });
    }
    if (expr instanceof ConditionalExpression) {
      return copyWith(expr, {
        condition: resolve(expr.condition),
        whenTrue: resolve(expr.whenTrue),
        whenFalse: resolve(expr.whenFalse),
      });
    }
    if (expr instanceof ConversionExpression) {
      return copyWith(expr, {
        value: resolve(expr.value),
        size: expr.size && resolve(expr.size),
      });
    }
    if (expr instanceof OpaqueValueExpression) {
      return copyWith(expr, { operands: expr.operands.map(resolve) });
    }
    if (expr instanceof MemoryExpression) {
      const mr = expr.memref;
      const memref = copyWith(mr, {
        base: mr.base && this.resolvedRegisterOperand(mr.base, regs, at),
        index: mr.index && this.resolvedRegisterOperand(mr.index, regs, at),
      });
      return copyWith(expr, { memref });
    }
    return expr;
  }

  private resolvedRegisterOperand(
    reg: IRRegister,
    regs: Definitions,
    at?: number,
  ): IRRegister {
    const known = regs.get(this.rk(reg.name));
    if (
      known instanceof RegisterExpression &&
      (!this.nativeRegisterViews ||
        (this.arch.registerWriteDefines(reg.name, this.rk(reg.name)) &&
          this.arch.registerBitWidth(known.register.name) ===
            this.arch.registerBitWidth(reg.name)))
    ) return known.register;
    return this.freezeRead(reg, regs, at);
  }

  /** A killed value names the read at this instruction, not the entry register. */
  private freezeRead(
    reg: IRRegister,
    regs: Definitions,
    at?: number,
  ): IRRegister {
    if (reg.entry || reg.readAt !== undefined) return reg;
    if (this.holdsEntryValue(reg.name, regs)) return this.entryRead(reg);
    return at === undefined ? reg : copyWith(reg, { readAt: at });
  }

  private entryRead(reg: IRRegister): IRRegister {
    return reg.entry || reg.readAt !== undefined ||
        !this.isTrackedRegister(reg.name)
      ? reg
      : copyWith(reg, { entry: true });
  }
}
