import { isReadRange } from "./AddressRange.ts";

/** Local requirement records retain a role and position, not a signature. */
export interface SwiftProtocolSlot {
  owner: string;
  protocol: string;
  slot: number;
  kind: string;
  instance: boolean;
  async: boolean;
  conditional?: number;
  retroactive?: boolean;
  generic?: boolean;
}

interface Section {
  name: string;
  vaddr: number;
  paddr?: number;
  size: number;
}

export interface SwiftConformance {
  addr: number;
  protocol: number;
  type: number;
  table: number;
  conditional: number;
  retroactive: boolean;
  tableWords?: number;
}

export function swiftMetadataReader(
  sections: readonly Section[],
  read: (addr: number, size: number) => Uint8Array | undefined,
  relocation: (addr: number) => string | undefined,
  rebase?: (addr: number) => number | undefined,
) {
  const ranges = sections.filter((s) =>
    typeof s?.name === "string" && isReadRange(s.vaddr, s.size)
  ).map((s) => ({ ...s, name: s.name.replace(/^\d+\./, "") }));
  const code = ranges.find((s) => s.name === "__TEXT.__text");
  const imageBase = code?.paddr !== undefined
    ? code.vaddr - code.paddr
    : undefined;
  const descriptors = ranges.filter((s) =>
    /^__TEXT\.__(const|constg_swiftt)$/.test(s.name)
  );
  const tables = ranges.filter((s) =>
    /^__(DATA|AUTH)_CONST\.__const$/.test(s.name)
  );
  const pointers = ranges.filter((s) =>
    /^__(DATA|AUTH)(_CONST)?\.__(got|auth_got|const)$/.test(s.name)
  );
  // Limit transport reads to referenced pages with room for a record
  // crossing the boundary. Drop a partial index on a short read or budget hit.
  const pages = new Map<number, DataView>();
  let failed = false;
  function bytes(regions: Section[], at: number, size: number) {
    const region = regions.find((s) =>
      at >= s.vaddr && at + size <= s.vaddr + s.size
    );
    if (!region || failed) return;
    const start = at - (at - region.vaddr) % 4096;
    let page = pages.get(start);
    if (!page) {
      const length = Math.min(8192, region.vaddr + region.size - start);
      const data = pages.size < 512 ? read(start, length) : undefined;
      if (data?.length !== length) {
        failed = true;
        return;
      }
      page = new DataView(data.buffer, data.byteOffset, length);
      pages.set(start, page);
    }
    if (at - start + size > page.byteLength) return;
    return new DataView(page.buffer, page.byteOffset + at - start, size);
  }
  function pointer(at: number, data: DataView, offset: number) {
    if (relocation(at)) return;
    const raw = data.getBigUint64(offset, true);
    const target = rebase?.(at) ?? Number(raw);
    if (!Number.isSafeInteger(target) || target <= 0) return;
    if (raw === BigInt(target)) return target;
    // The loader's rebase index can outlive a byte edit. Accept an encoded
    // offset only if its current bits still agree with the loader target.
    if (imageBase === undefined || !Number.isSafeInteger(imageBase)) return;
    if (
      (raw & 0x8007fff000000000n) === 0n &&
      imageBase + Number(raw & 0xfffffffffn) === target
    ) return target;
    if (
      (raw >> 62n) === 2n &&
      imageBase + Number(raw & 0xffffffffn) === target
    ) return target;
  }
  function descriptor(at: number, indirect: boolean) {
    if (!indirect) return at;
    if (at % 8) return;
    const data = bytes(pointers, at, 8);
    if (data) return pointer(at, data, 0);
  }
  return {
    code,
    descriptor,
    pointer,
    descriptorBytes: (at: number, size: number) => bytes(descriptors, at, size),
    tableBytes: (at: number, size: number) => bytes(tables, at, size),
    get failed() {
      return failed;
    },
  };
}

// icj supplies the descriptors from __swift5_protos. Check the descriptor
// kind and the table's back pointer independently before joining any slots.
export function swiftProtocolSlots(
  memory: ReturnType<typeof swiftMetadataReader>,
  records: readonly SwiftConformance[],
  owners: ReadonlyMap<number, string>,
  protocols: ReadonlyMap<number, string>,
  unknown: Set<number>,
): Map<number, SwiftProtocolSlot[]> | undefined {
  const result = new Map<number, SwiftProtocolSlot[]>();
  const { code, descriptor, pointer, descriptorBytes, tableBytes } = memory;
  if (memory.failed) return;
  if (!records.length || !protocols.size || !code) return result;
  const kinds = ["", "method", "init", "getter", "setter", "read", "modify"];
  let budget = 256 * 1024;
  for (const record of records) {
    if (memory.failed) return;
    const { addr, table, type, tableWords, conditional, retroactive } = record;
    const indirect = !!(record.protocol & 1);
    const pd = descriptor(record.protocol - Number(indirect), indirect);
    const protocol = pd && protocols.get(pd);
    if (!pd || !protocol || pd % 4 || table % 8) continue;
    const header = descriptorBytes(pd, 24);
    if (!header || (header.getUint32(0, true) & 31) !== 3) continue;
    // Generic requirements in the protocol signature precede its members.
    const signature = header.getUint32(12, true);
    const count = header.getUint32(16, true);
    if (!count || count > 256 || signature > 256) continue;
    if (tableWords !== undefined && tableWords !== count + 1) continue;
    const requirements = descriptorBytes(pd + 24 + 12 * signature, count * 8);
    const entries = tableBytes(table, (count + 1) * 8);
    if (!requirements || !entries || pointer(table, entries, 0) !== addr) {
      continue;
    }
    budget -= count;
    if (budget < 0) return;
    const owner = owners.get(type);
    for (let i = 0; i < count; i++) {
      const slot = i + 1;
      const impl = pointer(table + slot * 8, entries, slot * 8);
      if (!impl || impl < code.vaddr || impl >= code.vaddr + code.size) {
        continue;
      }
      const flags = requirements.getUint32(i * 8, true);
      const kind = kinds[flags & 15];
      // Base protocols, associated metadata and unknown roles occupy slots
      // too. Never reinterpret one of them as a callable requirement.
      if (!owner || !kind || flags & 0xffc0) {
        unknown.add(impl);
        continue;
      }
      const aliases = result.get(impl) ?? [];
      aliases.push({
        owner,
        protocol,
        slot,
        kind,
        instance: !!(flags & 16),
        async: !!(flags & 32),
        conditional,
        retroactive,
        generic: tableWords !== undefined,
      });
      result.set(impl, aliases);
    }
  }
  if (memory.failed) return;
  return result;
}
