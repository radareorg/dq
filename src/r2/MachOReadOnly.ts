export interface ReadOnlyRange {
  start: number;
  end: number;
}

/** SG_READ_ONLY segments become immutable after dyld's fixups, despite initprot. */
export function machOReadOnlyRanges(bytes: Uint8Array): ReadOnlyRange[] {
  if (bytes.length < 32) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0xfeedfacf) return [];
  const count = view.getUint32(16, true),
    size = view.getUint32(20, true),
    end = 32 + size;
  if (count > 4096 || end > bytes.length) return [];
  const ranges: ReadOnlyRange[] = [];
  let offset = 32;
  for (let i = 0; i < count; i++) {
    if (offset + 8 > end) return [];
    const command = view.getUint32(offset, true),
      length = view.getUint32(offset + 4, true);
    if (length < 8 || offset + length > end) return [];
    if (command === 0x19) {
      if (length < 72) return [];
      const flags = view.getUint32(offset + 68, true);
      if (flags & 0x10) {
        const start = Number(view.getBigUint64(offset + 24, true)),
          size = Number(view.getBigUint64(offset + 32, true));
        if (
          !Number.isSafeInteger(start) || !Number.isSafeInteger(size) ||
          !Number.isSafeInteger(start + size)
        ) return [];
        ranges.push({ start, end: start + size });
      }
    }
    offset += length;
  }
  return offset === end ? ranges : [];
}
