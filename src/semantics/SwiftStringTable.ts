import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { swiftUTF8Literal } from "./SwiftLiteralGetter.ts";

type Image = Pick<Radare2Interface, "readReadOnlyBytes">;

// An outlined array of StaticString has two object words followed by
// count and capacity. Each pointer-backed element occupies three words.
// Only accept immutable image bytes, including the pointed-to text.
export function swiftStringTable(image: Image, address: number, count: number) {
  if (
    !Number.isSafeInteger(address) || address <= 0 || address % 8 ||
    !Number.isInteger(count) || count < 2 || count > 64
  ) return;
  const size = 32 + 24 * count;
  const bytes = image.readReadOnlyBytes?.(address, size);
  if (bytes?.length !== size) return;
  const view = new DataView(Uint8Array.from(bytes).buffer);
  const word = (at: number) => Number(view.getBigUint64(at, true));
  if (word(16) !== count || word(24) !== count * 2) return;
  const keys: string[] = [];
  const seen = new Set<string>();
  for (let at = 32; at < size; at += 24) {
    const flags = word(at + 16);
    if (flags !== 0 && flags !== 2) return;
    const value = swiftUTF8Literal(image, word(at), word(at + 8), flags === 2);
    if (value === undefined) return;
    const normalized = value.normalize("NFC");
    if (seen.has(normalized)) return;
    seen.add(normalized);
    keys.push(value);
  }
  return keys;
}
