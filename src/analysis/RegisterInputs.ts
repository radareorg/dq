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
  IRExpression,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  isPlainValue,
  MemoryExpression,
  RegisterExpression,
  someRegisterRead,
  someRegisterWrite,
} from "../ir/IR.ts";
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
    Array<{ reads: Set<string>; writes: Set<string> }>
  >();
  for (const b of cfg.blocks) {
    effects.set(
      b.addr,
      b.ops.map((op) => {
        const reads = new Set<string>(), writes = new Set<string>();
        const lift = opaquePacket(op)
          ? undefined
          : parser.liftAll(op.esil ?? "", op.addr);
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
        const read = (expr: IRExpression) => {
          const visit = (e: IRExpression): void => {
            if (e instanceof AssignExpression) {
              visit(e.src);
              if (e.dst instanceof MemoryExpression) visit(e.dst);
              return;
            }
            if (cancelledRegisterBits(e, arch)) return;
            if (e instanceof RegisterExpression) {
              const reg = canonical(e.register.name);
              if (reg && !writes.has(reg)) reads.add(reg);
            }
            if (e instanceof MemoryExpression) {
              for (const r of [e.memref.base, e.memref.index]) {
                const reg = r && canonical(r.name);
                if (reg && !writes.has(reg)) reads.add(reg);
              }
            }
            if (!(e instanceof MemoryExpression)) {
              for (
                const value of Object.values(e)
              ) {
                if (value instanceof IRExpression) visit(value);
                else if (Array.isArray(value)) {
                  for (const child of value) {
                    if (child instanceof IRExpression) visit(child);
                  }
                }
              }
            }
          };
          visit(expr);
        };
        for (const expr of lift?.effects ?? []) {
          if (
            expr instanceof AssignExpression &&
            expr.dst instanceof RegisterExpression
          ) {
            read(expr.src);
            const reg = canonical(expr.dst.register.name);
            // Scalar ESIL alone cannot prove that every active lane wrote.
            if (
              !op.opex?.simt && reg &&
              arch.registerWriteDefines(expr.dst.register.name, reg)
            ) {
              writes.add(reg);
            }
          } else if (expr instanceof AssignExpression) {
            read(expr.src);
            if (expr.dst instanceof IRMemoryRef) {
              read(new MemoryExpression(expr.dst));
            } else if (expr.dst instanceof IRExpression) read(expr.dst);
          } else read(expr);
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
        return { reads, writes };
      }),
    );
  }
  const incoming = new Map<number, Set<string>>([[entry, new Set(candidates)]]);
  const pending = [entry], inputs = new Set<string>();
  while (pending.length) {
    const addr = pending.shift()!, state = new Set(incoming.get(addr));
    for (const { reads, writes } of effects.get(addr) ?? []) {
      for (const r of reads) if (state.has(r)) inputs.add(r);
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
  return { inputs, leafWrites: leaf ? written : undefined };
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
export function readsStaleRegister(
  expr: IRExpression,
  insts: readonly IRInstruction[],
  call: number,
  arch: ArchModel,
  producer?: number,
): boolean {
  return someRegisterRead(expr, (reg) => {
    if (reg.entry || !arch.isGeneralPurposeRegister(reg.name)) return false;
    const first = reg.readAt !== undefined
      ? insts.findIndex((inst) => inst.addr === reg.readAt)
      : producer;
    if (first === undefined) return false;
    if (first < 0 || first > call) return true;
    const views = arch.overlappingRegisters(reg.name);
    for (let i = first; i < call; i++) {
      const inst = insts[i];
      if (
        inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        inst.isCall() && !arch.isPreservedByCall(inst, reg.name) ||
        someRegisterWrite(inst, (name) => views.has(name))
      ) return true;
    }
    return false;
  });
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

/** One reader per immutable instruction list and query policy. Remember
 * only the last long interval per spelling. A later use scans the new
 * suffix first, so a clobber or a partial write still stops the query. */
export function registerWriteIndex(
  insts: readonly IRInstruction[],
  arch: ArchModel,
  options: RegisterQuery = {},
) {
  type Span = { end: number; write: ReturnType<typeof registerWriteBefore> };
  let spans: Map<string, Span> | undefined;
  function read(name: string, before: number) {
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
  return {
    read,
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
) {
  const block = options.blocks?.get(insts[before]?.addr);
  const overlap = arch.overlappingRegisters(name);
  for (let idx = before - 1; idx >= start; idx--) {
    const inst = insts[idx];
    if (
      options.blocks?.get(inst.addr) !== block || inst.unlifted?.length ||
      instructionHasStateBarrier(inst) ||
      inst.isReturn()
    ) return null;
    if (
      inst.isCall() &&
      !(options.preserved && arch.isPreservedByCall(inst, name))
    ) return null;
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
      if (overlap.has(target)) return null;
      continue;
    }
    const effects = instructionExprs(inst);
    // Operand-only moves still kill the entry value even without a replayable source.
    const operand = inst.operands[0];
    if (
      !effects.length && inst.opcode === IROpcode.Assign &&
      operand instanceof IRRegister &&
      (overlap.has(operand.name) ||
        options.stopAtStackWrite && arch.isStackPointer(operand.name))
    ) return null;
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
  }
  return undefined;
}
