// src/analysis/structurer/LocalVarMapper.ts
// Extracted from Structurer.ts - handles local variable mapping and naming

import {
  AssignExpression,
  ConstantExpression,
  IRFunction,
  IRInstruction,
  IRVariableFact,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  parseStackSlotKey,
  stackSlotFactFromRef,
  stackSlotFromMemoryRef,
  stackSlotKey,
  StackSlotNameMap,
} from "./StackSlot.ts";

/**
 * Builds and manages local variable name mappings.
 */
export class LocalVarMapper {
  private log = new Logger("LocalVarMapper");

  /**
   * Build a local variable map from IRFunction locals and args.
   * Maps typed stack slot identities to variable names.
   */
  buildLocalVarMap(irf: IRFunction, arch?: ArchModel): StackSlotNameMap {
    const localVarMap = new StackSlotNameMap(arch);

    for (const fact of irf.localVarFacts || []) {
      this.addVarFact(localVarMap, fact);
    }

    // Process locals
    const localsList = irf.locals || ([] as any);
    for (const l of localsList) {
      const fact = stackSlotFactFromRef(
        (l as any).ref,
        "r2-local",
        l.name,
        arch,
      );
      if (fact) localVarMap.setFact(fact);
    }

    // Process function arguments (for x86-32, args are at positive offsets from ebp)
    for (const arg of irf.args) {
      const fact = stackSlotFactFromRef(
        (arg as any).ref,
        "r2-arg",
        arg.name,
        arch,
      );
      if (fact) localVarMap.setFact(fact);
    }

    if (localVarMap.size > 0) {
      this.log.debug(`Local var map built for ${irf.name}`);
    }

    return localVarMap;
  }

  private addVarFact(
    localVarMap: StackSlotNameMap,
    fact: IRVariableFact,
  ): void {
    if (fact.storage.kind !== "stack") return;
    localVarMap.setFact({
      id: {
        base: fact.storage.base,
        baseRole: fact.storage.baseRole,
        offset: fact.storage.offset,
        width: fact.storage.width,
      },
      sourceName: fact.name,
      provenance: fact.kind === "arg" ? "r2-arg" : "r2-local",
    });
  }

  /**
   * Rename a variable across all mappings
   */
  renameVariable(
    localVarMap: StackSlotNameMap,
    oldName: string,
    newName: string,
  ): void {
    localVarMap.renameValue(oldName, newName);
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
    localVarMap: StackSlotNameMap,
    insts: IRInstruction[],
  ): string[] {
    const candidates: string[] = [];

    for (const [key, name] of Array.from(localVarMap.entries())) {
      const slot = parseStackSlotKey(key);
      if (!slot) continue;

      let sawConst = false;
      let sawReg = false;

      for (const inst of insts) {
        if (inst.expr instanceof AssignExpression) {
          const dst = (inst.expr as AssignExpression).dst;
          const src = (inst.expr as AssignExpression).src;
          if (dst instanceof MemoryExpression) {
            const dstSlot = stackSlotFromMemoryRef(
              dst.memref,
              localVarMap.arch,
            );
            if (dstSlot && stackSlotKey(dstSlot) === stackSlotKey(slot)) {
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
