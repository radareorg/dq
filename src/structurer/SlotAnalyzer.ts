// src/analysis/structurer/SlotAnalyzer.ts
// Extracted from Structurer.ts - handles stack slot analysis and string resolution

import {
  AssignExpression,
  ConstantExpression,
  IRInstruction,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";
import {
  StackSlotFact,
  stackSlotKey,
  stackStoreSlotFromInstruction,
} from "./StackSlot.ts";

/**
 * Information about a stack slot being analyzed
 */
export interface SlotInfo {
  key: string;
  fact: StackSlotFact;
  sawLoad: boolean;
  constVal?: string;
}

/**
 * Analyzes stack slots for patterns like conditional string assignments.
 */
export class SlotAnalyzer {
  private log = new Logger("SlotAnalyzer");

  /**
   * Find a constant string assigned to a register by looking backward through instructions
   */
  findConstStringForReg(
    insts: IRInstruction[],
    startIdx: number,
    regName: string,
  ): string | undefined {
    for (let k = startIdx; k >= 0 && k >= startIdx - 50; k--) {
      const pi = insts[k];
      if (pi && pi.expr instanceof AssignExpression) {
        const d = (pi.expr as AssignExpression).dst;
        const s = (pi.expr as AssignExpression).src;
        if (d instanceof RegisterExpression) {
          if (d.register && d.register.name === regName) {
            if (
              s instanceof ConstantExpression &&
              (s.constant as any).resolvedString
            ) {
              return (s.constant as any).resolvedString as string;
            }
          }
        }
      }
    }
    return undefined;
  }

  /**
   * Collect stack slot information by scanning memory stores
   */
  collectSlots(
    insts: IRInstruction[],
    arch?: ArchModel,
  ): Map<string, SlotInfo> {
    const slots = new Map<string, SlotInfo>();

    for (let i = 0; i < insts.length; i++) {
      const inst = insts[i];
      if (inst.expr instanceof AssignExpression) {
        const src = (inst.expr as AssignExpression).src;
        const id = stackStoreSlotFromInstruction(inst, arch);
        if (id) {
          const key = stackSlotKey(id);
          let ent = slots.get(key);
          if (!ent) {
            ent = {
              key,
              fact: { id, provenance: "memory-store" },
              sawLoad: false,
            };
            slots.set(key, ent);
          }

          // Direct constant store provides constVal
          if (
            src instanceof ConstantExpression &&
            (src.constant as any).resolvedString
          ) {
            ent.constVal = (src.constant as any).resolvedString as string;
          }

          // If store is from register, try to trace the register to a prior const string
          if (src instanceof RegisterExpression) {
            const rn = src.register?.name;
            if (rn) {
              const s = this.findConstStringForReg(insts, i - 1, rn);
              if (s && !ent.constVal) ent.constVal = s;
              ent.sawLoad = true;
            }
          }

          if (src instanceof MemoryExpression) {
            ent.sawLoad = true;
          }
        }
      }
    }

    return slots;
  }

  /**
   * Find a candidate slot that has both a constant string and a load (for ternary synthesis)
   */
  findTernaryCandidate(slots: Map<string, SlotInfo>): SlotInfo | undefined {
    return Array.from(slots.values()).find((s) => s.constVal && s.sawLoad);
  }
}
