import { swiftStringTable } from "../src/semantics/SwiftStringTable.ts";
import { swiftStringLiteralValue } from "../src/semantics/SwiftLiteralGetter.ts";

const keys = ["", "é", "a\0b", "abcdefgh🌀abcde🐭", "default"];
for (
  const change of [
    "",
    "count",
    "capacity",
    "badUtf8",
    "ascii",
    "scalar",
    "duplicate",
    "truncated",
    "writable",
    "terminator",
    "pointer",
  ]
) {
  const data = new Uint8Array(0x800);
  const word = (at: number, n: number) =>
    new DataView(data.buffer).setBigUint64(at, BigInt(n), true);
  word(16, keys.length + Number(change === "count"));
  word(24, 2 * keys.length + Number(change === "capacity"));
  for (const [i, key] of keys.entries()) {
    const at = 32 + i * 24;
    const p = 0x200 + 64 * i;
    const text = change === "duplicate" && i === 2 ? "e\u0301" : key;
    const chars = new TextEncoder().encode(text);
    data.set(chars, p);
    word(at, 0x1000 + p);
    word(at + 8, chars.length);
    word(at + 16, chars.every((b) => b < 128) ? 2 : 0);
  }
  if (change === "scalar") word(48, 1);
  if (change === "badUtf8") data[0x240] = 0xc0;
  if (change === "ascii") word(72, 2);
  if (change === "terminator") data[0x242] = 1;
  if (change === "pointer") word(32, 2 ** 54);
  const image = {
    readReadOnlyBytes(at: number, n: number) {
      if (change === "writable" && at === 0x1240) return;
      const start = at - 0x1000;
      return Array.from(
        data.slice(start, start + n - Number(change === "truncated")),
      );
    },
  };
  const result = swiftStringTable(image, 0x1000, keys.length);
  if (change ? !!result : JSON.stringify(result) !== JSON.stringify(keys)) {
    throw Error("table " + change);
  }
  if (
    !change &&
    (swiftStringLiteralValue(
          0x1000000000000015n,
          0x80000000000012a0n,
          image,
        ) !== keys[3] ||
      swiftStringLiteralValue(
          0xd000000000000015n,
          0x80000000000012a0n,
          image,
        ) !== undefined)
  ) throw Error("UTF-8 length or flags");
}
