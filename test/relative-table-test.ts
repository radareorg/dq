import { relativeTableCases } from "../src/passes/RelativeTable.ts";

const layout = {
  tableAddr: 0x100,
  tableBase: 0x400,
  count: 3,
  width: 2,
  signed: true,
  scale: 2,
  alignment: 4,
};
function decode(hex: string, little: boolean, options = layout) {
  return relativeTableCases({
    readHex: () => hex,
    getByteOrder: () => little ? "little" : "big",
  }, options);
}
for (const little of [true, false]) {
  const cases = decode(little ? "feff02000200" : "fffe00020002", little);
  if (
    cases?.[0].jump !== 0x3fc || cases[1].jump !== 0x404 ||
    cases[1].jump !== cases[2].jump || cases[2].addr !== 0x104
  ) throw Error("signed relative entries, aliases or byte order");
}
for (
  const invalid of [
    "",
    "0000000000",
    "00000000000000",
    "0000000000zz",
    "010000000000",
  ]
) {
  if (decode(invalid, true)) {
    throw Error("accepted bad length, encoding or alignment");
  }
}
if (decode("feff02000200", true, { ...layout, tableBase: 0 })) {
  throw Error("negative target");
}
if (
  decode("feff02000200", true, { ...layout, signed: false })?.[0].jump !==
    0x203fc
) throw Error("unsigned offset");
