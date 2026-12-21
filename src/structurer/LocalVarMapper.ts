import type { IRFunction } from "../ir/IR.ts";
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
