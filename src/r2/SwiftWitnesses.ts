import {
  type SwiftSymbolInfo,
  swiftSymbolInfo,
} from "../semantics/SwiftDemangler.ts";
import { isReadRange } from "./AddressRange.ts";
import { swiftAssociatedTypes } from "./SwiftAssociatedTypes.ts";
import {
  type SwiftConformance,
  type SwiftProtocolSlot,
  swiftProtocolSlots,
} from "./SwiftProtocolSlots.ts";

/** One concrete implementation of an imported Swift protocol requirement. */
export interface SwiftWitness {
  owner: string;
  member: string;
  requirement: SwiftSymbolInfo;
  /** A concrete substitution for this conformance's getter result. */
  associatedResult?: string;
}

interface Section {
  name: string;
  vaddr: number;
  size: number;
}

export class SwiftWitnessIndex extends Map<number, SwiftWitness[]> {
  // Keep unnamed slots separate from requirements with a verified ABI.
  slots = new Map<number, SwiftProtocolSlot[]>();
}

/**
 * Mach-O __swift5_proto is an array of relative conformance pointers.
 * For a resilient protocol the descriptor pairs each requirement with its
 * implementation. Local protocols instead use a static witness table.
 * Conditional requirements and retroactive contexts move the array.
 */
export function swiftWitnesses(
  sections: readonly Section[],
  classes: () => readonly {
    lang: string;
    addr: number;
    classname: string;
    attr?: string[];
  }[],
  read: (addr: number, size: number) => Uint8Array | undefined,
  relocation: (addr: number) => string | undefined,
  rebase?: (addr: number) => number | undefined,
): SwiftWitnessIndex {
  const result = new SwiftWitnessIndex();
  const section = (name: string) =>
    sections.find((s) =>
      typeof s?.name === "string" &&
      s.name.replace(/^\d+\./, "") === "__TEXT." + name &&
      isReadRange(s.vaddr, s.size)
    );
  const table = section("__swift5_proto");
  const data = section("__const");
  const code = section("__text");
  if (!table || !data || !code || table.size % 4 || table.size > 256 * 1024) {
    return result;
  }

  const owners = new Map<number, string>();
  const protocols = new Map<number, string>();
  const conflicts = new Set<number>();
  for (const cls of classes()) {
    if (
      cls?.lang === "swift" && Number.isSafeInteger(cls.addr) &&
      cls.addr > 0 && cls.addr % 4 === 0 && typeof cls.classname === "string" &&
      /^[\w$]+(?:\.[\w$]+)+$/.test(cls.classname)
    ) {
      const names = Array.isArray(cls.attr) && cls.attr.includes("interface")
        ? protocols
        : owners;
      if (
        (owners.has(cls.addr) || protocols.has(cls.addr)) &&
        names.get(cls.addr) !== cls.classname
      ) conflicts.add(cls.addr);
      names.set(cls.addr, cls.classname);
    }
  }
  for (const addr of conflicts) {
    owners.delete(addr);
    protocols.delete(addr);
  }
  if (!owners.size) return result;
  const bytes = read(table.vaddr, table.size);
  if (bytes?.length !== table.size) return result;
  const pointers = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const descriptors = new Set<number>();
  for (let i = 0; i < table.size; i += 4) {
    const rel = pointers.getInt32(i, true);
    const at = table.vaddr + i + rel;
    if (
      rel && at % 4 === 0 && at >= data.vaddr &&
      at + 16 <= data.vaddr + data.size
    ) {
      descriptors.add(at);
    }
  }

  // Group adjacent descriptors into bounded reads. Never scan all of
  // __const or issue a transport query per record.
  let substitutions: ReturnType<typeof swiftAssociatedTypes> | undefined;
  const methods = new Map<string, SwiftSymbolInfo | undefined>();
  const ordered = [...descriptors].sort((a, b) => a - b);
  let budget = 4 * 1024 * 1024;
  let start = 0, end = 0;
  const unresolved = new Set<number>();
  const local: SwiftConformance[] = [];
  let view: DataView;
  for (const [index, at] of ordered.entries()) {
    const limit = Math.min(
      ordered[index + 1] ?? data.vaddr + data.size,
      at + 20 + 256 * 8,
    );
    if (at + 16 > limit) continue;
    if (limit > end) {
      start = at;
      end = Math.min(data.vaddr + data.size, start + 65536);
      budget -= end - start;
      if (budget < 0) return new SwiftWitnessIndex();
      const chunk = read(start, end - start);
      if (chunk?.length !== end - start) return new SwiftWitnessIndex();
      view = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
    }
    const word = (offset: number) => view.getInt32(at - start + offset, true);
    const flags = word(12);
    const type = word(4);
    if ((flags === 0 || flags === 8) && word(0) && word(8)) {
      local.push({
        addr: at,
        protocol: at + word(0),
        type: type ? at + 4 + type : -1,
        indirectType: flags === 8,
        table: at + 8 + word(8),
      });
      continue;
    }
    if ((flags !== 0x10000 && flags !== 0x30000) || at + 20 > limit) continue;
    const owner = type && type % 4 === 0
      ? owners.get(at + 4 + type)
      : undefined;
    const count = word(16);
    if (count < 1 || at + 20 + count * 8 > limit) continue;

    // RelativeIndirectablePointer uses bit zero for an indirect reference.
    const imported = (offset: number) => {
      const rel = word(offset);
      if (!(rel & 1)) return;
      return relocation(at + offset + rel - 1)?.replace(/^(?:reloc\.)?_?/, "");
    };
    const proto = imported(0);
    const prefix = proto?.startsWith("$s") && proto.endsWith("Mp")
      ? proto.slice(0, -2)
      : undefined;
    for (let i = 0; i < count; i++) {
      const offset = 20 + i * 8;
      const rel = word(offset + 4);
      const addr = at + offset + 4 + rel;
      if (!rel || addr < code.vaddr || addr >= code.vaddr + code.size) continue;
      const name = imported(offset);
      if (
        !owner || !prefix || !name?.startsWith(prefix) ||
        !name.endsWith("Tq")
      ) {
        unresolved.add(addr);
        continue;
      }
      if (!methods.has(name)) methods.set(name, swiftSymbolInfo(name));
      const requirement = methods.get(name);
      const member = requirement?.owner &&
        requirement.path.slice(requirement.owner.split(".").length).join(".");
      if (
        !requirement || !member || requirement.ownerKind !== "Protocol" ||
        requirement.wrappers[0] !== "MethodDescriptor"
      ) {
        unresolved.add(addr);
        continue;
      }
      const entries = result.get(addr) ?? [];
      const entry: SwiftWitness = { owner, member, requirement };
      const associated =
        requirement.owner === "Swift.Identifiable" && member === "id.getter"
          ? "ID"
          : requirement.owner === "Swift.RawRepresentable" &&
              member === "rawValue.getter"
          ? "RawValue"
          : undefined;
      if (associated) {
        substitutions ??= swiftAssociatedTypes(
          sections,
          owners,
          read,
          relocation,
          rebase,
        );
        entry.associatedResult = substitutions.get(
          (at + 4 + type) + "." + associated,
        );
      }
      entries.push(entry);
      result.set(addr, entries);
    }
  }
  const slots = swiftProtocolSlots(
    sections,
    local,
    owners,
    protocols,
    unresolved,
    read,
    relocation,
    rebase,
  );
  if (!slots) return new SwiftWitnessIndex();
  // A partially decoded set of aliases cannot prove a unique owner or ABI.
  for (const addr of slots.keys()) if (result.has(addr)) unresolved.add(addr);
  for (const addr of unresolved) {
    result.delete(addr);
    slots.delete(addr);
  }
  result.slots = slots;
  return result;
}
