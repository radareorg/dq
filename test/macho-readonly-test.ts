import { machOReadOnlyRanges } from "../src/r2/MachOReadOnly.ts";
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log("PASS " + name);
}
const bytes = new Uint8Array(32 + 72), view = new DataView(bytes.buffer);
view.setUint32(0, 0xfeedfacf, true);
view.setUint32(16, 1, true);
view.setUint32(20, 72, true);
view.setUint32(32, 0x19, true);
view.setUint32(36, 72, true);
view.setBigUint64(56, 0x100000000n, true);
view.setBigUint64(64, 0x1000n, true);
view.setUint32(92, 3, true);
assert(
  "initially writable Mach-O segments are not assumed immutable",
  machOReadOnlyRanges(bytes).length === 0,
);
view.setUint32(100, 0x10, true);
const ranges = machOReadOnlyRanges(bytes);
assert(
  "SG_READ_ONLY proves protection after fixups",
  ranges.length === 1 && ranges[0].start === 0x100000000 &&
    ranges[0].end === 0x100001000,
);
assert(
  "truncated load commands cannot prove immutability",
  machOReadOnlyRanges(bytes.subarray(0, 90)).length === 0,
);
view.setUint32(36, 8, true);
assert(
  "undersized segment commands cannot supply flags",
  machOReadOnlyRanges(bytes).length === 0,
);
