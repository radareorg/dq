import { constantAdjustment } from "../ir/ConstantFolding.ts";
import { addressOperand } from "../arch/Instructions.ts";
import {
  AssignExpression,
  hasFixedBaseOffset,
  type IRFunction,
  type IRInstruction,
  memoryBitWidth,
  memoryReference,
  RegisterExpression,
  someRegisterWrite,
} from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { entryFrame, stackSlotFromRef, StackSlotNameMap } from "./StackSlot.ts";

export class LocalVarMapper {
  buildLocalVarMap(irf: IRFunction, arch?: ArchModel): StackSlotNameMap {
    const names = new StackSlotNameMap(
      arch,
      arch &&
        entryFrame(irf.basicBlocks.get(irf.addr)?.instructions ?? [], arch),
    );
    for (const { storage, name } of irf.localVarFacts) {
      if (storage.kind === "stack") names.setSlot(storage, name);
    }
    // Direct IR clients can supply locals without host metadata.
    for (const variables of [irf.locals, irf.args]) {
      for (const { ref, name, type } of variables) {
        const slot = stackSlotFromRef(ref, type?.size, arch);
        if (slot) names.setSlot(slot, name);
      }
    }
    if (arch && irf.callingConvention?.name === "amd64" && irf.entryBlock) {
      mapMovingStack(irf, arch, names);
    }
    return names;
  }
  generateUniqueName(
    localVarMap: StackSlotNameMap,
    baseName: string,
  ): string {
    const existing = new Set(localVarMap.values());
    if (!existing.has(baseName)) return baseName;

    let idx = 0;
    let name = baseName;
    while (existing.has(name)) {
      idx++;
      name = `${baseName}${idx}`;
    }
    return name;
  }
}

// afvj numbers SP slots from the deepest frame. On SysV AMD64, pushes
// for outgoing arguments can make it deeper than the frame used by the
// prologue. Require independent saves at the same SP to prove the bias.
// Apply it only to individual accesses confirmed by the host, never to
// every occurrence of an offset (which can denote several different slots).
function mapMovingStack(
  ir: IRFunction,
  arch: ArchModel,
  names: StackSlotNameMap,
) {
  // Incoming stack arguments live in the caller's frame. This mapping
  // only describes local objects in the callee's allocation.
  if (
    ir.localVarFacts.some((f) => f.kind === "arg" && f.storage.kind === "stack")
  ) return;
  const locals = new Map(ir.localVarFacts.map((f) => [f.name, f]));
  const access = (inst: IRInstruction) => {
    if (
      inst.mnemonic !== "mov" || !inst.variableAccess ||
      !(inst.expr instanceof AssignExpression)
    ) return;
    const store = memoryReference(inst.expr.dst);
    const ref = store ?? memoryReference(inst.expr.src);
    if (
      !ref || !hasFixedBaseOffset(ref) || !arch.isStackPointer(ref.base.name) ||
      ref.offset < 0
    ) return;
    const uses = store ? inst.variableAccess.writes : inst.variableAccess.reads;
    if (uses.length !== 1) return;
    const fact = locals.get(uses[0]);
    const slot = fact?.storage;
    const bits = memoryBitWidth(ref);
    if (
      !fact || fact.kind !== "local" || slot?.kind !== "stack" ||
      slot.baseRole !== "stack" ||
      !arch.sameRegister(slot.base, ref.base.name) ||
      !bits || !slot.width || bits > slot.width ||
      bits !== slot.width &&
        (store || fact.type?.isPointer || fact.type?.isArray)
    ) return;
    return { ref, name: fact.name, delta: slot.offset - ref.offset, store };
  };
  let bias: number | undefined;
  const saves = new Set<number>();
  for (const i of ir.entryBlock.instructions) {
    if (i.isCall() || i.isJump() || i.isReturn()) break;
    if (someRegisterWrite(i, (n) => arch.isStackPointer(n))) {
      saves.clear();
      bias = undefined;
      continue;
    }
    const a = access(i);
    if (!a?.store) continue;
    if (a.delta <= 0 || a.delta % 8 || bias !== undefined && bias !== a.delta) {
      return;
    }
    bias = a.delta;
    saves.add(a.ref.offset);
  }
  if (bias === undefined || saves.size < 2) return;
  // A fixed discrepancy alone can be an analysis artifact. Require an
  // actual spill and reload of the same word at both frame depths.
  const saved = new Set<string>(), reloaded = new Set<string>();
  for (const b of ir.basicBlocks.values()) {
    for (const i of b.instructions) {
      const a = access(i);
      if (!a || memoryBitWidth(a.ref) !== 64) continue;
      if (a.store && a.delta === bias) saved.add(a.name);
      if (!a.store && a.delta === 0) reloaded.add(a.name);
    }
  }
  if (![...saved].some((name) => reloaded.has(name))) return;
  for (const b of ir.basicBlocks.values()) {
    for (const i of b.instructions) {
      const a = access(i);
      if (a && a.delta >= 0 && a.delta <= bias && a.delta % 8 === 0) {
        names.setAccess(i.addr, a.ref, a.name, a.store ? "write" : "read");
      }
      if (
        i.mnemonic !== "lea" || !(i.expr instanceof AssignExpression) ||
        i.variableAccess?.reads.length !== 1
      ) continue;
      const name = i.variableAccess.reads[0];
      const slot = locals.get(name)?.storage;
      const change = constantAdjustment(i.expr.src);
      if (
        slot?.kind !== "stack" || slot.baseRole !== "stack" ||
        change?.offset === undefined ||
        !(change.base instanceof RegisterExpression) ||
        !arch.sameRegister(change.base.register.name, slot.base)
      ) continue;
      const delta = slot.offset - change.offset;
      if (delta >= 0 && delta <= bias && delta % 8 === 0) {
        names.stackAddresses.set(i.expr.src, name);
        const operand = addressOperand(i);
        if (
          operand && hasFixedBaseOffset(operand) &&
          operand.base.name === slot.base &&
          operand.offset === change.offset
        ) names.setAccess(i.addr, operand, name, "address");
      }
    }
  }
}
