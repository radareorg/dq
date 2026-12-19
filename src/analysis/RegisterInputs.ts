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
  instructionExprs,
  instructionHasStateBarrier,
  IRExpression,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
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
  const candidates = arch.getArgumentRegisters();
  const xtensa = isXtensa(arch);
  const canonical = (name: string) =>
    candidates.find((r) => arch.sameRegister(r, name));
  const parser = new EsilParser(
    arch.getRegisterSizes(),
    arch.programCounterName(),
  );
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
            if (reg && arch.registerWriteDefines(expr.dst.register.name, reg)) {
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
  return inputs;
}

/** An entry read in a later ABI slot preserves the positions before it. */
export function inputRegisterPrefix(
  registers: readonly string[],
  inputs: ReadonlySet<string>,
): string[] {
  const count = registers.reduce((n, reg, i) => inputs.has(reg) ? i + 1 : n, 0);
  return registers.slice(0, count);
}

/** A missing definition reaches entry (undefined) or stops at a barrier
 * (null). Only the former permits inferring a parameter. */
export function registerDefinitionBefore(
  insts: readonly IRInstruction[],
  before: number,
  name: string,
  arch: ArchModel,
  options: {
    stopAtStackWrite?: boolean;
    fallthrough?: boolean;
    preserved?: boolean;
  } = {},
) {
  const overlap = arch.overlappingRegisters(name);
  for (let idx = before - 1; idx >= 0; idx--) {
    const inst = insts[idx];
    if (
      instructionHasStateBarrier(inst) || inst.isReturn() ||
      inst.isCall() &&
        !(options.preserved && arch.isPreservedByCall(inst, name)) ||
      inst.isJump() && !(options.fallthrough && inst.opcode === IROpcode.CJmp &&
          inst.endAddr === insts[idx + 1]?.addr)
    ) return null;
    const effects = instructionExprs(inst);
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      if (e instanceof ConditionalEffectExpression) {
        // A lifted guard writes the PC on its taken edge. It cannot
        // change a data register on the verified fallthrough edge.
        if (
          inst.opcode === IROpcode.CJmp && !arch.isProgramCounter(name) &&
          [...e.whenTrue, ...e.whenFalse].every((effect) =>
            effect instanceof AssignExpression &&
            effect.dst instanceof RegisterExpression &&
            arch.isProgramCounter(effect.dst.register.name)
          )
        ) continue;
        return null;
      }
      if (
        !(e instanceof AssignExpression) ||
        !(e.dst instanceof RegisterExpression)
      ) continue;
      const dst = e.dst.register.name;
      if (options.stopAtStackWrite && arch.isStackPointer(dst)) return null;
      if (arch.registerWriteDefines(dst, name)) return { src: e.src, idx };
      if (overlap.has(dst)) return null;
    }
  }
  return undefined;
}
