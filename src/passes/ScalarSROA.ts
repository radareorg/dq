// Prove private scalar storage from the original accesses. Keep the memory
// effects intact for reaching definitions, loop detection and ABI recovery.
// The structurer binds each accepted address to a single typed local.
import type { Snapshot } from "./DefinitionState.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import { stackSlotFromRef, type StackSlotId } from "../structurer/StackSlot.ts";
import { integerSlotType, PrivateFrameAnalysis } from "./PrivateFrame.ts";

export interface ScalarSlot extends StackSlotId {
  width: number;
  type: TypeInfo;
  name: string;
  inferred: boolean;
  acrossCall?: boolean;
  /** A single reaching copy, or just the value before the first update. */
  copy?: "invariant" | "initial";
}

export function stackScalars(
  fn: IRFunction,
  arch: ArchModel,
  snapshots: ReadonlyMap<number, Snapshot>,
): ScalarSlot[] {
  const entry = fn.basicBlocks.get(fn.addr);
  if (
    !entry || entry.predecessors.size || fn.observableRegisters ||
    fn.attributes.interrupt || fn.attributes.naked || fn.attributes.variadic ||
    fn.summary?.variadic || fn.args.some(isVariadicParameter) ||
    fn.args.some((a) => a.type.isPointer || a.type.isArray) ||
    fn.javascriptVm || fn.callsPreserveRegisters ||
    fn.exceptionHandlers.length ||
    fn.swiftResume || fn.goSignature
  ) return [];

  const frame = new PrivateFrameAnalysis(arch, snapshots);
  // Visit the entry first regardless of the host's block enumeration.
  const blocks = new Set([entry, ...fn.basicBlocks.values()]);
  for (const block of blocks) {
    if (block !== entry && !block.predecessors.size) return [];
    frame.restoring = false;
    frame.released = 0;
    for (const inst of block.instructions) {
      if (!frame.visit(inst, block === entry, !block.successors.size)) {
        return [];
      }
    }
  }

  const { sp, fp, accesses } = frame;
  const ranges = [...accesses.values()].sort((a, b) => a.start - b.start);
  let previous: typeof ranges[number] | undefined;
  for (const range of ranges) {
    if (previous && previous.end > range.start) {
      previous.valid = range.valid = false;
    }
    if (!previous || previous.end < range.end) previous = range;
  }
  const reserved = new Set(
    [...fn.locals, ...fn.args, ...fn.localVarFacts].map((v) => v.name),
  );
  const result: ScalarSlot[] = [];
  for (const range of ranges) {
    if (!range.valid || !range.reads || range.start < frame.privateStart) {
      continue;
    }
    const { slot, width, start, end, copy } = range;
    let type = range.type;
    let name: string | undefined, conflict = false;
    const check = (
      other: StackSlotId,
      n: string,
      t: TypeInfo | undefined,
      arg: boolean,
    ) => {
      const base = other.baseRole === "stack" ? sp : fp;
      if (base === undefined || !other.width) {
        conflict = true;
        return;
      }
      const at = base + other.offset;
      if (at >= end || at + other.width / 8 <= start) return;
      if (
        arg || at !== start || slot.base !== other.base ||
        other.width !== width ||
        !integerSlotType(t, width) || name && n !== name ||
        type && t && type.name !== t.name
      ) conflict = true;
      name = n;
      type ??= t;
    };
    for (const fact of fn.localVarFacts) {
      if (fact.storage.kind === "stack") {
        check(fact.storage, fact.name, fact.type, fact.kind === "arg");
      }
    }
    for (const v of [...fn.locals, ...fn.args]) {
      const other = stackSlotFromRef(v.ref, v.type.size, arch);
      if (other) check(other, v.name, v.type, fn.args.includes(v));
    }
    if (
      conflict ||
      name && (arch.isRegister(name) || fn.args.some((a) => a.name === name))
    ) continue;
    // A name shared with another storage location cannot identify a copy.
    if (
      name && (fn.locals.filter((v) => v.name === name).length > 1 ||
        fn.localVarFacts.filter((v) => v.name === name).length > 1)
    ) continue;
    // Displacements below the allocated frame may belong to a red
    // zone. Require host evidence before treating one as private.
    if (!name && start < sp) continue;
    const inferred = !name;
    if (!name) {
      const stem = "var_" + (slot.baseRole === "frame" ? "bp" : "sp") + "_" +
        Math.abs(slot.offset).toString(16) + "h";
      name = stem;
      for (let i = 2; reserved.has(name); i++) name = stem + "_" + i;
      reserved.add(name);
    }
    result.push({
      ...slot,
      width,
      name,
      type: type ?? TypeInfo.integer(width, false),
      inferred,
      ...(Number.isFinite(frame.privateStart) ? { acrossCall: true } : {}),
      copy,
    });
  }
  return result;
}
