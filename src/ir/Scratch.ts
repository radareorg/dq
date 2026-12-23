import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  collectRegisterReads,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRInstruction,
  IROpcode,
  RegisterExpression,
} from "./IR.ts";

export interface RegisterAccess {
  reads: Set<string>;
  writes: string[];
}

// Check each value separately. A definition on one arm of a diamond cannot
// kill the incoming value on its sibling. Cycles without a kill are unknown.
export function scratchDead(
  arch: ArchModel,
  names: readonly string[],
  list: readonly IRInstruction[],
  successors: ReadonlySet<IRBasicBlock> = new Set(),
  decode?: (inst: IRInstruction) => RegisterAccess | undefined,
): boolean {
  return names.every((name) => {
    const visited = new Map<IRBasicBlock, boolean>();
    const check = (
      ops: readonly IRInstruction[],
      next: ReadonlySet<IRBasicBlock>,
      depth: number,
    ): boolean => {
      if (depth > 128) return false;
      for (const inst of ops) {
        if (
          inst.isCall() || inst.isReturn() || inst.tailCall ||
          inst.sourceStatement !== undefined ||
          inst.syscallClobbers || inst.unlifted?.length ||
          instructionHasStateBarrier(inst) ||
          inst.opcode === IROpcode.Trap
        ) return false;
        const effects = instructionExprs(inst);
        const access = effects.length ? undefined : decode?.(inst);
        if (!access && !effects.length && inst.opcode !== IROpcode.Nop) {
          return false;
        }
        const reads = access?.reads ?? new Set<string>();
        collectRegisterReads(inst, reads);
        if (
          arch.isRead(name, reads) || arch.includesRegister([...reads], name)
        ) return false;
        if (inst.isJump()) {
          if (
            inst !== ops.at(-1) ||
            next.size !== (inst.opcode === IROpcode.CJmp ? 2 : 1)
          ) return false;
          break;
        }
        if (inst.opcode === IROpcode.Cmov) continue;
        const writes = access?.writes ?? [];
        for (const effect of effects) {
          if (
            effect instanceof AssignExpression &&
            effect.dst instanceof RegisterExpression &&
            !effect.dst.register.temporary
          ) {
            writes.push(effect.dst.register.name);
          }
        }
        if (writes.some((dst) => arch.registerWriteCovers(dst, name))) {
          return true;
        }
      }
      if (!next.size) return false;
      for (const block of next) {
        if (!visited.has(block)) {
          visited.set(block, false);
          visited.set(
            block,
            check(block.instructions, block.successors, depth + 1),
          );
        }
        if (!visited.get(block)) return false;
      }
      return true;
    };
    return check(list, successors, 0);
  });
}
