import { controlOnlyGuard, selectOperands } from "../arch/Instructions.ts";
import type { FunctionCFG, InstructionInfo } from "../r2/RadareInterface.ts";
import {
  extractMnemonic,
  isCallMnemonic,
  opcodeFromOperationType,
} from "../arch/Instructions.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { opaquePacket } from "./InstructionPacket.ts";
import { EsilParser } from "../r2/esil.ts";
import { isXtensa, xtensaCallStorage } from "../semantics/Xtensa.ts";
import { xtensaLoop } from "../semantics/XtensaLoops.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  expressionHasStateBarrier,
  instructionExprs,
  instructionHasStateBarrier,
  type IRExpression,
  type IRInstruction,
  type IRMemoryRef,
  IROpcode,
  isPlainValue,
  memoryReference,
  operandRegisterWrite,
  RegisterExpression,
  someIRExpression,
  someRegisterRead,
  someRegisterWrite,
  storeFromOperands,
  storeReference,
} from "../ir/IR.ts";
import { mayAlias } from "../ir/Storage.ts";
import { cancelledRegisterBits } from "../ir/ValueEquality.ts";

/** Entry register values read on at least one CFG path before a definition.
 * This deliberately reports storage, not source arity or aggregate types.
 */
export function registerInputs(
  cfg: FunctionCFG,
  entry: number,
  arch: ArchModel,
  callInputs?: (op: InstructionInfo) => readonly string[],
): Set<string> {
  return registerInputFacts(cfg, entry, arch, callInputs).inputs;
}

// Only an unconditional full write in a completely lifted leaf can
// disprove a reported input. A partial lift can still prove a read.
// `possible` adds every entry value still live at an unlifted operation, so a
// register missing from it is proven not to be an input.
export function registerInputFacts(
  cfg: FunctionCFG,
  entry: number,
  arch: ArchModel,
  callInputs?: (op: InstructionInfo) => readonly string[],
) {
  const block = cfg.blocks[0];
  const written = new Set<string>();
  let leaf = cfg.blocks.length === 1 && block?.addr === entry &&
    opcodeFromOperationType(block.ops.at(-1) ?? {}) === IROpcode.Ret;
  const candidates = arch.getArgumentRegisters();
  const xtensa = isXtensa(arch);
  const canonical = (name: string) =>
    candidates.find((r) => arch.sameRegister(r, name));
  const parser = EsilParser.forArch(arch);
  const effects = new Map<
    number,
    Array<{ reads: Set<string>; writes: Set<string>; maybe: Set<string> }>
  >();
  for (const b of cfg.blocks) {
    effects.set(
      b.addr,
      b.ops.map((op) => {
        const reads = new Set<string>(), writes = new Set<string>();
        const maybe = new Set<string>();
        // CET landing pads have no GPR inputs. Treating the empty ESIL
        // as opaque keeps every entry alias live across later full writes.
        if (
          op.type === "null" && !op.esil?.trim() && !op.opex?.simt &&
          /^endbr(?:32|64)$/.test(extractMnemonic(op))
        ) {
          return { reads, writes, maybe };
        }
        const lift = opaquePacket(op)
          ? undefined
          : parser.liftAll(op.esil ?? "", op.addr);
        if (
          !lift?.complete || op.opex?.packet || op.opex?.simt ||
          !op.esil?.trim() && op.type !== "nop"
        ) { for (const r of candidates) maybe.add(r); }
        // A failed parse quarantines every write. Slot reads are still
        // evidence for entry values, except for explicit packet forwarding.
        if (!lift || (op.opex?.packet && !lift.complete)) {
          const slots = op.opex?.packet?.slots;
          const source = (name: unknown) => {
            const reg = typeof name === "string" && canonical(name);
            if (reg) reads.add(reg);
          };
          for (const slot of Array.isArray(slots) ? slots : []) {
            if (!slot?.predicate?.new) source(slot?.predicate?.reg);
            if (!Array.isArray(slot?.operands)) continue;
            for (const arg of slot.operands) {
              if (!arg || arg.forwarded) continue;
              if (arg.type === "reg" && arg.rw !== 2) source(arg.value);
              source(arg.base);
              source(arg.index);
            }
          }
        }
        for (const expr of lift?.effects ?? []) {
          someRegisterRead(expr, (input) => {
            const reg = canonical(input.name);
            if (reg && !writes.has(reg)) reads.add(reg);
            return false;
          }, (node) => !!cancelledRegisterBits(node, arch));
          // Guarded and partial writes can leave the entry value live.
          if (
            !op.opex?.simt && expr instanceof AssignExpression &&
            expr.dst instanceof RegisterExpression
          ) {
            const name = expr.dst.register.name;
            const reg = canonical(name);
            if (reg && arch.registerWriteDefines(name, reg)) writes.add(reg);
          }
        }
        // A compare can leave its operands solely in the sampled flag
        // result, even when none of the emitted flag writes mention them.
        if (lift?.flagResult && !writes.size) {
          someRegisterRead(lift.flagResult, (input) => {
            const reg = canonical(input.name);
            if (reg) reads.add(reg);
            return false;
          }, (node) => !!cancelledRegisterBits(node, arch));
        }
        const loop = xtensa && !op.opex?.packet && xtensaLoop(op);
        if (loop) {
          const source = canonical(loop.source);
          if (source && !writes.has(source)) reads.add(source);
        }
        // A native call consumes its explicit setup and replaces caller values.
        // Implicit forwarding requires a separate, authoritative callee signature.
        const storage = xtensa && !op.opex?.packet
          ? xtensaCallStorage(op)
          : undefined;
        const opcode = opcodeFromOperationType(op);
        const call = opcode === IROpcode.Call ||
          opcode === undefined && isCallMnemonic(extractMnemonic(op));
        if (storage || call) {
          if (storage && /^callx/.test(op.opcode ?? op.disasm ?? "")) {
            const target = canonical(`a${parseInt(op.bytes!.slice(2, 4), 16)}`);
            if (target && !writes.has(target)) reads.add(target);
          }
          for (const input of callInputs?.(op) ?? []) {
            const reg = canonical(input);
            if (reg && !writes.has(reg)) reads.add(reg);
          }
          for (const r of candidates) {
            if (!storage?.preservedRegisters?.includes(r)) writes.add(r);
          }
        }
        if (leaf) {
          if (
            !op.esil?.trim() || !lift?.complete || !lift.effects.length ||
            lift.effects.some(expressionHasStateBarrier) || op.opex?.packet ||
            op.opex?.simt ||
            call || storage ||
            (opcode === IROpcode.Ret && op !== b.ops.at(-1)) ||
            opcode === IROpcode.Jmp ||
            opcode === IROpcode.CJmp
          ) leaf = false;
          else for (const reg of writes) written.add(reg);
        }
        return { reads, writes, maybe };
      }),
    );
  }
  const incoming = new Map<number, Set<string>>([[entry, new Set(candidates)]]);
  const pending = [entry], inputs = new Set<string>();
  const possible = new Set<string>();
  while (pending.length) {
    const addr = pending.shift()!, state = new Set(incoming.get(addr));
    for (const { reads, writes, maybe } of effects.get(addr) ?? []) {
      for (const r of reads) if (state.has(r)) inputs.add(r);
      for (const r of maybe) if (state.has(r)) possible.add(r);
      for (const r of writes) state.delete(r);
    }
    for (const succ of cfg.blocks.find((b) => b.addr === addr)?.succs ?? []) {
      const old = incoming.get(succ);
      if (!old) {
        incoming.set(succ, new Set(state));
        pending.push(succ);
      } else if ([...state].some((r) => !old.has(r))) {
        for (const r of state) old.add(r);
        pending.push(succ);
      }
    }
  }
  for (const r of inputs) possible.add(r);
  return { inputs, leafWrites: leaf ? written : undefined, possible };
}

/** An entry read in a later ABI slot preserves the positions before it. */
export function inputRegisterPrefix(
  registers: readonly string[],
  inputs: ReadonlySet<string>,
): string[] {
  const count = registers.reduce((n, reg, i) => inputs.has(reg) ? i + 1 : n, 0);
  return registers.slice(0, count);
}

/** Frozen snapshot reads carry their own point. Scans supply the producer. */
export function readsStaleValue(
  expr: IRExpression,
  insts: readonly IRInstruction[],
  call: number,
  arch: ArchModel,
  producer?: number,
): boolean {
  // The snapshot already accounts for memory kills. For explicit scans
  // check every source load, including those nested inside arithmetic.
  if (
    producer !== undefined && someIRExpression(expr, (node) => {
      const ref = memoryReference(node);
      return !!ref &&
        (!!ref.hardwareRegister ||
          inputsChanged(insts, arch, producer, call, [], ref));
    })
  ) return true;
  return someRegisterRead(expr, (reg) => {
    // With frame-pointer omission the ABI frame register may hold an
    // ordinary input until the epilogue restores it before a tail call.
    if (
      reg.entry || (!arch.isGeneralPurposeRegister(reg.name) &&
        !arch.isFramePointer(reg.name))
    ) return false;
    const first = reg.readAt !== undefined
      ? insts.findIndex((inst) => inst.addr === reg.readAt)
      : producer;
    if (first === undefined) return false;
    if (first < 0 || first > call) return true;
    return inputsChanged(insts, arch, first, call, [reg.name]);
  });
}

// The first instruction may already have produced the expression. In
// that case check only later effects in its packet, never the call itself.
export function inputsChanged(
  insts: readonly IRInstruction[],
  arch: ArchModel,
  from: number,
  until: number,
  reads: readonly string[],
  memory: boolean | IRMemoryRef = false,
  call = false,
  after?: number,
) {
  if (!reads.length && !memory) return false;
  const views = reads.map((name) => arch.registerViews(name));
  const overlaps = (name: string) => views.some((view) => view.has(name));
  for (let i = from; i < until; i++) {
    const inst = insts[i];
    const producer = i === from && after !== undefined;
    if (
      !producer && (inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        inst.isCall() &&
          (memory || reads.some((reg) => !arch.isPreservedByCall(inst, reg))))
    ) return true;
    const start = producer ? after + 1 : 0;
    if (
      memory &&
      (writesMemory(inst, start, memory === true ? undefined : memory, arch) ||
        call &&
          instructionExprs(inst).some((effect, k) =>
            k >= start && effect instanceof ConditionalEffectExpression
          ))
    ) return true;
    if (views.length && someRegisterWrite(inst, overlaps, start)) return true;
  }
  return false;
}

interface RegisterQuery {
  stopAtStackWrite?: boolean;
  fallthrough?: boolean;
  preserved?: boolean;
  blocks?: ReadonlyMap<number, number>;
}

/** A missing definition reaches entry (undefined) or stops at a barrier
 * (null). Only the former permits inferring a parameter. A conditional
 * write is a definition, but only a select-aware consumer can replay it. */
export function registerDefinitionBefore(
  insts: readonly IRInstruction[],
  before: number,
  name: string,
  arch: ArchModel,
  options?: RegisterQuery,
) {
  return definition(registerWriteBefore(insts, before, name, arch, options));
}

function definition(write: ReturnType<typeof registerWriteBefore>) {
  if (!write) return write;
  return write.src ? { src: write.src, idx: write.idx } : null;
}

/** One reader per instruction list and query policy. Call invalidate after
 * in-place rewrites. Insertions and removals invalidate on length change. Remember
 * only the last long interval per spelling. A later use scans the new
 * suffix first, so a clobber or a partial write still stops the query. */
export function registerWriteIndex(
  insts: readonly IRInstruction[],
  arch: ArchModel,
  options: RegisterQuery = {},
) {
  type Span = { end: number; write: ReturnType<typeof registerWriteBefore> };
  let spans: Map<string, Span> | undefined;
  let length = insts.length;
  function invalidate() {
    length = insts.length;
    spans = positions = undefined;
  }
  function lookup(name: string, before: number) {
    if (length !== insts.length) invalidate();
    const span = spans?.get(name);
    const reuse = span && before > (span.write?.idx ?? -1) ? span : undefined;
    if (reuse && before <= reuse.end) return reuse.write;
    const write = registerWriteBefore(
      insts,
      before,
      name,
      arch,
      options,
      reuse?.end,
      true,
    );
    if (write === undefined && reuse) {
      reuse.end = before;
      return reuse.write;
    }
    if (write !== null && before - (write?.idx ?? -1) >= 16) {
      (spans ??= new Map()).set(name, { end: before, write });
    }
    return write;
  }
  // Build positions only for consumers that start from an instruction
  // or a frozen read address. Match indexOf/findIndex on duplicate keys.
  let positions: Map<IRInstruction | number, number> | undefined;
  function position(key: IRInstruction | number) {
    if (length !== insts.length) invalidate();
    if (!positions) {
      positions = new Map();
      for (let i = insts.length - 1; i >= 0; i--) {
        positions.set(insts[i], i);
        positions.set(insts[i].addr, i);
      }
    }
    return positions.get(key) ?? -1;
  }
  function read(name: string, before: number) {
    const value = lookup(name, before);
    return value && "call" in value ? null : value;
  }
  return {
    call(name: string, before: number) {
      const value = lookup(name, before);
      return value && "call" in value ? value.idx : -1;
    },
    invalidate,
    read,
    position,
    definition: (name: string, before: number) =>
      definition(read(name, before)),
  };
}

export function registerWriteBefore(
  insts: readonly IRInstruction[],
  before: number,
  name: string,
  arch: ArchModel,
  options: RegisterQuery = {},
  start = 0,
  includeCalls = false,
) {
  const local = localRegion(insts, before, options.blocks, options.fallthrough);
  const overlap = arch.registerViews(name);
  const blocksReplay = (reg: string) =>
    overlap.has(reg) || !!options.stopAtStackWrite && arch.isStackPointer(reg);
  for (let idx = before - 1; idx >= start; idx--) {
    const inst = insts[idx];
    if (!local(inst)) return null;
    if (
      inst.isCall() &&
      !(options.preserved && arch.isPreservedByCall(inst, name))
    ) {
      if (
        includeCalls && inst.canReplayCall() &&
        !someRegisterWrite(inst, (r) => overlap.has(r))
      ) return { idx, call: true, src: undefined, dst: undefined };
      return null;
    }
    if (inst.isJump()) {
      // Layout alone cannot override an explicit edge or establish a PC value.
      if (
        !options.fallthrough || inst.opcode !== IROpcode.CJmp ||
        inst.endAddr !== insts[idx + 1]?.addr ||
        (inst.fail ?? inst.endAddr) !== inst.endAddr ||
        arch.isProgramCounter(name)
      ) return null;
    }
    if (inst.opcode === IROpcode.Cmov) {
      const select = selectOperands(inst);
      if (!select) return null;
      const target = select.dst.name;
      if (options.stopAtStackWrite && arch.isStackPointer(target)) return null;
      if (arch.registerWriteDefines(target, name)) {
        return { idx, src: undefined, dst: undefined };
      }
      if (overlap.has(target) || inst.registerWrites?.some(blocksReplay)) {
        return null;
      }
      continue;
    }
    const effects = instructionExprs(inst);
    const operand = operandRegisterWrite(inst);
    if (operand && blocksReplay(operand.name)) return null;
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      if (e instanceof ConditionalEffectExpression) {
        if (inst.opcode === IROpcode.CJmp) {
          if (controlOnlyGuard(e, arch)) continue;
          return null;
        }
        // A guarded update can leave another register available on both paths.
        const independent = (effect: IRExpression) =>
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          !overlap.has(effect.dst.register.name) &&
          !arch.isProgramCounter(effect.dst.register.name) &&
          !(options.stopAtStackWrite &&
            arch.isStackPointer(effect.dst.register.name)) &&
          isPlainValue(effect.src, false);
        if (
          !isPlainValue(e.condition, false) ||
          !e.whenTrue.every(independent) || !e.whenFalse.every(independent)
        ) return null;
        continue;
      }
      if (
        !(e instanceof AssignExpression) ||
        !(e.dst instanceof RegisterExpression)
      ) continue;
      const dst = e.dst.register.name;
      if (options.stopAtStackWrite && arch.isStackPointer(dst)) return null;
      if (arch.registerWriteDefines(dst, name)) {
        return { src: e.src, dst: e.dst, idx };
      }
      if (overlap.has(dst)) return null;
    }
    // A decoder-only write has no expression we can safely replay.
    if (inst.registerWrites?.some(blocksReplay)) return null;
  }
  return undefined;
}

// Evaluate on demand so the common adjacent producer costs one probe.
export function localRegion(
  insts: readonly IRInstruction[],
  before: number,
  blocks?: ReadonlyMap<number, number>,
  fallthrough = false,
) {
  const block = blocks?.get(insts[before]?.addr);
  return (inst: IRInstruction) =>
    (!blocks || block !== undefined && blocks.get(inst.addr) === block) &&
    (fallthrough || !inst.isJump()) && !inst.isReturn() &&
    !inst.unlifted?.length &&
    !instructionHasStateBarrier(inst) &&
    (!inst.callSummary?.doesNotReturn || !!inst.conditionalCall);
}

export function writesMemory(
  inst: IRInstruction,
  start = 0,
  read?: IRMemoryRef,
  arch?: ArchModel,
): boolean {
  const aliases = (node: IRExpression) => {
    if (!(node instanceof AssignExpression)) return false;
    const dest = storeReference(inst, node);
    return !!dest && (!read || mayAlias(read, dest, arch));
  };
  const raw = !start && storeFromOperands(inst);
  return !!raw && aliases(raw) ||
    instructionExprs(inst).some((e, i) =>
      i >= start && someIRExpression(e, aliases)
    );
}

// A caller may use the remaining argument registers as scratch storage.
// A definite write before the first read in a straight-line callee prefix
// rules out an incoming value. A partial write or branch proves nothing.
export function overwritesInputs(
  arch: ArchModel,
  entry: number,
  ops: readonly InstructionInfo[],
  registers: readonly string[],
): boolean {
  const pending = new Set(registers);
  let next = entry;
  for (const op of ops) {
    if (
      op.addr !== next || !op.size || op.size < 0 || op.delay ||
      op.opex?.packet || op.opex?.simt || op.cond && op.cond !== "al" ||
      op.esil?.includes("?{") || !op.regs_read || !op.regs_write ||
      !/^(?:mov|movs|movzx|movsx|movsxd|lea|ldr|ldrb|ldrh)(?:\.w)?$/.test(
        extractMnemonic(op),
      )
    ) return false;
    next += op.size;
    const dest = op.opex?.operands?.[0];
    if (
      dest?.type !== "reg" || typeof dest.value !== "string" ||
      !op.regs_write.includes(dest.value)
    ) return false;
    for (const reg of pending) {
      const aliases = arch.registerViews(reg);
      if (
        op.regs_read.some((read) => aliases.has(read)) ||
        op.opex?.operands?.slice(1).some((operand) =>
          [operand.base, operand.index, operand.value].some((name) =>
            typeof name === "string" && aliases.has(name)
          )
        )
      ) return false;
      if (arch.registerWriteDefines(dest.value, reg)) pending.delete(reg);
    }
    if (!pending.size) return true;
  }
  return false;
}
