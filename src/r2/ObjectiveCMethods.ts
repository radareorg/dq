import { isReadRange } from "./AddressRange.ts";

interface Section {
  name: string;
  vaddr: number;
  size: number;
}

/**
 * Compact Mach-O method lists use three signed, field-relative offsets.
 * The selector normally points through a selref, the type and IMP directly.
 * A selector can have implementations in unrelated classes. Keep a negative
 * entry when they disagree so callers never pick one by discovery order.
 */
export function objectiveCMethodEncodings(
  sections: readonly Section[],
  read: (at: number, size: number) => string,
  rebase: (slot: number) => number | undefined,
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  const section = (name: string) =>
    sections.find((s) =>
      typeof s?.name === "string" && s.name.endsWith("." + name) &&
      isReadRange(s.vaddr, s.size)
    );
  const table = section("__objc_methlist");
  const code = section("__text");
  if (!table || !code) return result;

  // Read each metadata section in bounded chunks, never a command per method.
  function load(s?: Section) {
    if (!s || s.size > 8 * 1024 * 1024) return;
    const bytes = new Uint8Array(s.size);
    for (let i = 0; i < bytes.length; i += 65536) {
      const n = Math.min(65536, bytes.length - i);
      const hex = read(s.vaddr + i, n);
      if (hex.length !== n * 2 || !/^[0-9a-f]+$/i.test(hex)) return;
      for (let j = 0; j < n; j++) {
        bytes[i + j] = parseInt(hex.slice(2 * j, 2 * j + 2), 16);
      }
    }
    const view = new DataView(bytes.buffer);
    return {
      start: s.vaddr,
      size: s.size,
      view,
      string(at: number) {
        const begin = at - s.vaddr;
        if (begin < 0 || begin >= bytes.length) return;
        let end = begin;
        while (end < bytes.length && end - begin < 1024) {
          const c = bytes[end++];
          if (c === 0) {
            return String.fromCharCode(...bytes.subarray(begin, end - 1));
          }
          if (c < 32 || c >= 127) return;
        }
      },
    };
  }
  const lists = load(table);
  const names = load(section("__objc_methname"));
  const types = load(section("__objc_methtype"));
  if (!lists || !names || !types) return result;
  const slots = load(section("__objc_selrefs"));
  function selectorPointer(at: number) {
    if (!slots) return;
    const i = at - slots.start;
    if (i < 0 || i % 8 || i + 8 > slots.size) return;
    const target = rebase(at) ?? (slots.view.getUint32(i, true) +
      slots.view.getUint32(i + 4, true) * 0x100000000);
    return Number.isSafeInteger(target) ? target : undefined;
  }

  const relative = (i: number) =>
    table.vaddr + i + lists.view.getInt32(i, true);
  for (let p = 0; p < table.size;) {
    if (p + 8 > table.size) return new Map();
    const flags = lists.view.getUint32(p, true);
    const count = lists.view.getUint32(p + 4, true);
    p += 8;
    if (
      (flags !== 0x8000000c && flags !== 0xc000000c) ||
      p + count * 12 > table.size
    ) return new Map();
    for (let i = 0; i < count; i++, p += 12) {
      const name = flags & 0x40000000
        ? relative(p)
        : selectorPointer(relative(p));
      const selector = name !== undefined ? names.string(name) : undefined;
      if (!selector) continue;
      const imp = relative(p + 8);
      const encoding =
        imp >= code.vaddr && imp < code.vaddr + code.size && !(imp % 4)
          ? types.string(relative(p + 4))
          : undefined;
      const prior = result.get(selector);
      result.set(
        selector,
        prior !== undefined && prior !== encoding ? null : encoding || null,
      );
    }
    // A list of odd length ends four bytes before the next aligned
    // header on linkers that give each list pointer alignment.
    if (
      (table.vaddr + p) % 8 === 4 && p + 4 <= table.size &&
      lists.view.getUint32(p, true) === 0
    ) p += 4;
  }
  return result;
}
