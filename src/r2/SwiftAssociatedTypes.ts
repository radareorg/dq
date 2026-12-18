import { isReadRange } from "./AddressRange.ts";

interface Section {
  name: string;
  vaddr: number;
  paddr?: number;
  size: number;
}

// Type references use the abbreviated Swift spellings. An indirect
// reference must name the nominal descriptor, never a metadata accessor.
const concreteTypes = new Map([
  ["SS", "String"],
  ["Si", "Int"],
  ["Su", "UInt"],
  ["Sb", "Bool"],
  ["Sf", "Float"],
  ["Sd", "Double"],
  ["12CoreGraphics7CGFloatV", "CGFloat"],
  ["10Foundation4UUIDV", "UUID"],
]);
for (const prefix of ["Int", "UInt"]) {
  for (const width of [8, 16, 32, 64]) {
    const type = prefix + width;
    concreteTypes.set("s" + type.length + type + "V", type);
  }
}

// Key by the conforming descriptor, exact protocol spelling and associated
// name. Unrelated protocols can both declare Element on the same type.
export function swiftAssociatedTypes(
  sections: readonly Section[],
  owners: ReadonlyMap<number, string>,
  read: (at: number, size: number) => Uint8Array | undefined,
  relocation: (at: number) => string | undefined,
  rebase?: (at: number) => number | undefined,
): Map<string, string | undefined> {
  const section = (name: string) =>
    sections.find((s) =>
      typeof s?.name === "string" && s.name.replace(/^\d+\./, "") === name &&
      isReadRange(s.vaddr, s.size)
    );
  const code = section("__TEXT.__text");
  const base = code && code.paddr !== undefined
    ? code.vaddr - code.paddr
    : undefined;
  const table = section("__TEXT.__swift5_assocty");
  const refs = section("__TEXT.__swift5_typeref");
  const names = section("__TEXT.__swift5_reflstr");
  const got = section("__DATA_CONST.__got") ?? section("__DATA.__got");
  if (!table || !refs || !names || table.size > 256 * 1024) return new Map();
  const bytes = read(table.vaddr, table.size);
  if (bytes?.length !== table.size) return new Map();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const ptr = (offset: number) => {
    const rel = view.getInt32(offset, true);
    return rel ? table.vaddr + offset + rel : -1;
  };

  // Read only referenced pages. Include enough overlap for a short token
  // straddling a page boundary. Keep every read within its own section.
  const pages = new Map<number, Uint8Array>();
  let failed = false;
  function token(s: Section | undefined, at: number) {
    if (!s || at < s.vaddr || at >= s.vaddr + s.size) return;
    const start = at - (at - s.vaddr) % 4096;
    let page = pages.get(start);
    if (!page) {
      const length = Math.min(4096 + 32, s.vaddr + s.size - start);
      if (failed || pages.size >= 128) {
        failed = true;
        return;
      }
      page = read(start, length);
      if (page?.length !== length) {
        failed = true;
        return;
      }
      pages.set(start, page);
    }
    return page.subarray(at - start, at - start + 32);
  }
  function text(b?: Uint8Array) {
    const end = b?.indexOf(0) ?? -1;
    return b && end > 0
      ? String.fromCharCode(...b.subarray(0, end))
      : undefined;
  }
  // The displacement is relative to the byte after the reference kind.
  function context(at: number, b: Uint8Array) {
    if (b.length < 5 || (b[0] !== 1 && b[0] !== 2)) return;
    const rel = new DataView(b.buffer, b.byteOffset, 5).getInt32(1, true);
    if (!rel) return;
    const target = at + 1 + rel;
    if (b[0] === 1) return target;
    if (target % 8) return;
    const symbol = relocation(target);
    if (symbol) {
      const body = symbol.match(/^(?:reloc\.)?_?\$s(\w+)Mn$/)?.[1];
      return body && concreteTypes.get(body);
    }
    // A patched slot already holds the descriptor address.
    const slot = token(got, target);
    if (!slot || slot.length < 8) return;
    const raw = new DataView(slot.buffer, slot.byteOffset, 8).getBigUint64(
      0,
      true,
    );
    const addr = Number(raw);
    if (Number.isSafeInteger(addr) && owners.has(addr)) return addr;
    // Without bin.relocs.apply, require the loader's rebase target and
    // the current DYLD_CHAINED_PTR_64_OFFSET bits to agree. Reject binds,
    // tagged pointers and edited offsets even if the cached addend matches.
    const dest = rebase?.(target);
    if (
      base !== undefined && dest !== undefined && owners.has(dest) &&
      (raw & 0x8007fff000000000n) === 0n &&
      base + Number(raw & 0xfffffffffn) === dest
    ) return dest;
  }

  // Read one complete concrete type, optionally wrapped in Optional or
  // Array. A symbolic displacement can itself contain several zero bytes.
  function substitution(at: number, owner: number) {
    const b = token(refs, at);
    if (!b) return;
    const array = b[0] === 0x53 && b[1] === 0x61 && b[2] === 0x79; // Say
    const start = array ? 3 : 0;
    const symbolic = b[start] === 1 || b[start] === 2;
    const end = b.indexOf(0, start + (symbolic ? 5 : 0));
    if (end < 0) return;
    const optional = !array && b[end - 2] === 0x53 && b[end - 1] === 0x67; // Sg
    if (array && b[end - 1] !== 0x47) return; // G
    const body = b.subarray(start, end - (array ? 1 : optional ? 2 : 0));
    let type: string | undefined;
    if (symbolic) {
      if (body.length !== 5) return;
      const nominal = context(at + start, body);
      type = typeof nominal === "number"
        ? (nominal === owner ? "Self" : owners.get(nominal))
        : nominal;
    } else {
      type = concreteTypes.get(String.fromCharCode(...body));
    }
    if (type) return array ? "[" + type + "]" : optional ? type + "?" : type;
  }

  const results = new Map<string, string | undefined>();
  for (let d = 0; d < table.size;) {
    if (table.size - d < 16) return new Map();
    const count = view.getUint32(d + 8, true);
    const stride = view.getUint32(d + 12, true);
    const next = d + 16 + count * stride;
    if (stride !== 8 || next > table.size) return new Map();
    const proto = text(token(refs, ptr(d + 4)));
    if (proto && /^\$s(?:S\w|\w+P)$/.test(proto)) {
      const b = token(refs, ptr(d));
      const owner = b?.[5] === 0 ? context(ptr(d), b) : undefined;
      if (typeof owner === "number" && owners.has(owner)) {
        for (let i = d + 16; i < next; i += stride) {
          const name = text(token(names, ptr(i)));
          if (!name || !/^[a-zA-Z_]\w*$/.test(name)) continue;
          const key = owner + "." + proto + "." + name;
          const type = substitution(ptr(i + 4), owner);
          results.set(
            key,
            results.has(key) && results.get(key) !== type ? undefined : type,
          );
        }
      }
    }
    d = next;
  }
  return failed ? new Map() : results;
}
