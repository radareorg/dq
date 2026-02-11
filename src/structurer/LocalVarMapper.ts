// src/analysis/structurer/LocalVarMapper.ts
// Extracted from Structurer.ts - handles local variable mapping and naming

import {
  AssignExpression,
  ConstantExpression,
  IRFunction,
  IRInstruction,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import { getFrameAliases, isStackBase } from "../arch/ArchUtils.js";
import { Logger } from "../utils/Logger.js";

/**
 * Builds and manages local variable name mappings.
 */
export class LocalVarMapper {
  private log = new Logger("LocalVarMapper");

  /**
   * Build a local variable map from IRFunction locals and args.
   * Maps base:offset keys to variable names.
   */
  buildLocalVarMap(irf: IRFunction): Map<string, string> {
    const localVarMap = new Map<string, string>();

    // Process locals
    const localsList = irf.locals || ([] as any);
    for (const l of localsList) {
      if (
        (l as any).ref &&
        (l as any).ref.base &&
        typeof (l as any).ref.offset === "number"
      ) {
        const key = `${(l as any).ref.base}:${(l as any).ref.offset}`;
        localVarMap.set(key, l.name);

        // Add alternative base names to increase chance of match
        const baseOrig = (l as any).ref.base;
        const aliases = getFrameAliases(baseOrig);
        for (const a of aliases) {
          if (a !== baseOrig) {
            localVarMap.set(`${a}:${(l as any).ref.offset}`, l.name);
          }
        }
      }
    }

    // Process function arguments (for x86-32, args are at positive offsets from ebp)
    for (const arg of irf.args) {
      if (
        (arg as any).ref &&
        (arg as any).ref.base &&
        typeof (arg as any).ref.offset === "number"
      ) {
        const key = `${(arg as any).ref.base}:${(arg as any).ref.offset}`;
        localVarMap.set(key, arg.name);
        const baseOrig = (arg as any).ref.base;
        const aliases = getFrameAliases(baseOrig);
        for (const a of aliases) {
          if (a !== baseOrig) {
            localVarMap.set(`${a}:${(arg as any).ref.offset}`, arg.name);
          }
        }
      }
    }

    if (localVarMap.size > 0) {
      this.log.debug(`Local var map built for ${irf.name}`);
    }

    return localVarMap;
  }

  /**
   * Rename a variable across all mappings
   */
  renameVariable(
    localVarMap: Map<string, string>,
    oldName: string,
    newName: string,
  ): void {
    for (const [k, v] of Array.from(localVarMap.entries())) {
      if (v === oldName) {
        localVarMap.set(k, newName);
      }
    }
  }

  /**
   * Generate a unique variable name that doesn't exist in the map
   */
  generateUniqueName(
    localVarMap: Map<string, string>,
    baseName: string,
  ): string {
    const existing = new Set(Array.from(localVarMap.values()));
    if (!existing.has(baseName)) return baseName;

    let idx = 0;
    let name = baseName;
    while (existing.has(name)) {
      idx++;
      name = `${baseName}${idx}`;
    }
    return name;
  }

  /**
   * Find variables that are conditionally assigned from both a constant string and a register.
   * These are candidates for ternary initialization (e.g., argv[1] vs "default").
   */
  findConditionalAssignmentCandidates(
    localVarMap: Map<string, string>,
    insts: IRInstruction[],
  ): string[] {
    const candidates: string[] = [];

    for (const [key, name] of Array.from(localVarMap.entries())) {
      const base = String(key).split(":")[0];
      if (!isStackBase(base)) continue;

      let sawConst = false;
      let sawReg = false;

      for (const inst of insts) {
        if (inst.expr instanceof AssignExpression) {
          const dst = (inst.expr as AssignExpression).dst;
          const src = (inst.expr as AssignExpression).src;
          if (dst instanceof MemoryExpression) {
            const mr = dst.memref;
            const key2 = `${mr.base?.name}:${mr.offset}`;
            if (
              key2 === key ||
              Math.abs(Number(mr.offset)) ===
                Math.abs(Number(key.split(":")[1]))
            ) {
              if (
                src instanceof ConstantExpression &&
                (src.constant as any).resolvedString
              ) {
                sawConst = true;
              }
              if (src instanceof RegisterExpression) {
                sawReg = true;
              }
            }
          }
        }
      }

      if (sawConst && sawReg) {
        candidates.push(name);
      }
    }

    return candidates;
  }
}
