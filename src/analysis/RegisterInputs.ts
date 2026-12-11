import type { FunctionCFG, InstructionInfo } from "../r2/RadareInterface.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { EsilParser } from "../r2/esil.ts";
import { isXtensa, xtensaCallStorage } from "../semantics/Xtensa.ts";
import { xtensaLoop } from "../semantics/XtensaLoops.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  IRExpression,
  IRMemoryRef,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";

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
        const read = (expr: IRExpression) => {
          const visit = (e: IRExpression): void => {
            if (e instanceof AssignExpression) {
              visit(e.src);
              if (e.dst instanceof MemoryExpression) visit(e.dst);
              return;
            }
            if (
              e instanceof BinaryOpExpression && !e.floating &&
              ["^", "-"].includes(e.op) &&
              e.left instanceof RegisterExpression &&
              e.right instanceof RegisterExpression &&
              arch.sameRegister(e.left.register.name, e.right.register.name)
            ) return;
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
        for (const expr of parser.parseAll(op.esil ?? "", op.addr)) {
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
        const loop = xtensa && xtensaLoop(op);
        if (loop) {
          const source = canonical(loop.source);
          if (source && !writes.has(source)) reads.add(source);
        }
        // A native call consumes its explicit setup and replaces caller values.
        // Implicit forwarding requires a separate, authoritative callee signature.
        const storage = xtensa ? xtensaCallStorage(op) : undefined;
        if (storage || /^(?:call|bl|blr)\b/.test(op.opcode ?? "")) {
          if (storage && /^callx/.test(op.opcode ?? op.disasm ?? "")) {
            const target = canonical(`a${parseInt(op.bytes!.slice(2, 4), 16)}`);
            if (target && !writes.has(target)) reads.add(target);
          }
          for (const input of callInputs?.(op) ?? []) {
            const reg = canonical(input);
            if (reg) reads.add(reg);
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
