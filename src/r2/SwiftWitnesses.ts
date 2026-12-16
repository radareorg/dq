import {
  type SwiftSymbolInfo,
  swiftSymbolInfo,
} from "../semantics/SwiftDemangler.ts";
import { isReadRange } from "./AddressRange.ts";
import { swiftAssociatedTypes } from "./SwiftAssociatedTypes.ts";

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

/**
 * Mach-O __swift5_proto is an array of relative conformance pointers.
 * For a resilient protocol the descriptor pairs each requirement with its
 * implementation. Only use direct nominal types and plain conformances.
 * Conditional requirements and retroactive contexts move the array.
 */
export function swiftWitnesses(
  sections: readonly Section[],
  classes: () => readonly { lang: string; addr: number; classname: string }[],
  read: (addr: number, size: number) => Uint8Array | undefined,
  relocation: (addr: number) => string | undefined,
  rebase?: (addr: number) => number | undefined,
): Map<number, SwiftWitness[]> {
  const result = new Map<number, SwiftWitness[]>();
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
  for (const cls of classes()) {
    if (
      cls?.lang === "swift" && typeof cls.classname === "string" &&
      /^[\w$]+(?:\.[\w$]+)+$/.test(cls.classname)
    ) {
      owners.set(cls.addr, cls.classname);
    }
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
      at + 20 <= data.vaddr + data.size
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
  let view: DataView;
  for (const [index, at] of ordered.entries()) {
    const limit = Math.min(
      ordered[index + 1] ?? data.vaddr + data.size,
      at + 20 + 256 * 8,
    );
    if (at + 20 > limit) continue;
    if (limit > end) {
      start = at;
      end = Math.min(data.vaddr + data.size, start + 65536);
      budget -= end - start;
      if (budget < 0) return new Map();
      const chunk = read(start, end - start);
      if (chunk?.length !== end - start) return new Map();
      view = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
    }
    const word = (offset: number) => view.getInt32(at - start + offset, true);
    const flags = word(12);
    if (flags !== 0x10000 && flags !== 0x30000) continue;
    const type = word(4);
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
  // A partially decoded set of aliases cannot prove a unique owner or ABI.
  for (const addr of unresolved) result.delete(addr);
  return result;
}
