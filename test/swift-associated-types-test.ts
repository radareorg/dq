import { swiftWitnesses } from "../src/r2/SwiftWitnesses.ts";

const bytes = new Uint8Array(0xa00);
const v = new DataView(bytes.buffer);
function word(at: number, x: number) {
  v.setUint32(at, x, true);
}
function rel(at: number, to: number) {
  word(at, to - at);
}
function symbolic(at: number, target: number, indirect = false) {
  bytes[at] = indirect ? 2 : 1;
  rel(at + 1, target);
}
function text(at: number, value: string) {
  bytes.set(new TextEncoder().encode(value + "\0"), at);
}
const sections = [
  { name: "__TEXT.__text", vaddr: 0x100, paddr: 0, size: 0x80 },
  { name: "__TEXT.__const", vaddr: 0x200, size: 0x100 },
  { name: "__TEXT.__swift5_proto", vaddr: 0x300, size: 8 },
  { name: "__TEXT.__swift5_assocty", vaddr: 0x400, size: 48 },
  { name: "__TEXT.__swift5_typeref", vaddr: 0x500, size: 256 },
  { name: "__TEXT.__swift5_reflstr", vaddr: 0x600, size: 64 },
  { name: "__DATA_CONST.__got", vaddr: 0x700, size: 0x80 },
];
const imports = new Map([
  [0x710, "_$ss12IdentifiableMp"],
  [0x718, "_$ss12IdentifiableP2id2IDQzvgTq"],
  [0x720, "_$sSYMp"],
  [0x728, "_$sSY8rawValue03RawB0QzvgTq"],
  [0x730, "reloc._$s12CoreGraphics7CGFloatVMn"],
]);
const classes = [{ lang: "swift", classname: "A.Choice", addr: 0x280 }];
symbolic(0x500, 0x280);
symbolic(0x508, 0x700, true);
word(0x700, 0x280);
text(0x510, "$ss12IdentifiableP");
text(0x530, "$sSY");
text(0x550, "SS");
symbolic(0x560, 0x730, true);
text(0x600, "ID");
text(0x610, "RawValue");
for (let i = 0; i < 2; i++) {
  const d = 0x200 + i * 32, a = 0x400 + i * 24;
  rel(0x300 + i * 4, d);
  rel(d, 0x711 + i * 16);
  rel(d + 4, 0x280);
  word(d + 12, 0x10000);
  word(d + 16, 1);
  rel(d + 20, 0x719 + i * 16);
  rel(d + 24, 0x100);
  rel(a, 0x500 + i * 8);
  rel(a + 4, 0x510 + i * 32);
  word(a + 8, 1);
  word(a + 12, 8);
  rel(a + 16, 0x600 + i * 16);
  rel(a + 20, i ? 0x550 : 0x500);
}
function check(expected: string, short = false, target?: number) {
  const entries = swiftWitnesses(
    sections,
    () => classes,
    (at, n) => bytes.subarray(at, at + n - (short && at === 0x500 ? 1 : 0)),
    (slot) => imports.get(slot),
    (slot) => slot === 0x700 ? target : undefined,
  ).get(0x100);
  const actual = entries?.map((e) => e.associatedResult).join("/");
  if (actual !== expected) {
    throw Error("expected " + expected + ", got " + actual);
  }
}
check("Self/String");
check("/", true);
for (
  const [encoding, type] of [
    ["Si", "Int"],
    ["Su", "UInt"],
    ["Sb", "Bool"],
    ["Sf", "Float"],
    ["Sd", "Double"],
    ["s5Int32V", "Int32"],
    ["s4Int32V", ""],
    ["SiSg", "Int?"],
    ["SSSg", "String?"],
    ["SaySiG", "[Int]"],
    ["SiSgSg", ""],
    ["SaySi", ""],
    ["SayxG", ""],
    ["x", ""],
  ]
) {
  text(0x550, encoding);
  check("Self/" + type);
}
text(0x550, "Say");
symbolic(0x553, 0x730, true);
text(0x558, "G");
imports.set(0x730, "_$ss5Int16VMn");
check("Self/[Int16]");
text(0x558, "GX");
check("Self/");
symbolic(0x550, 0x730, true);
text(0x555, "Sg");
check("Self/Int16?");
text(0x555, "SgSg");
check("Self/");
text(0x505, "Sg"); // An optional receiver cannot stand for its payload
check("/");
bytes[0x505] = 0;
text(0x550, "SS");
rel(0x414, 0x560);
for (
  const type of [
    "Int8",
    "Int16",
    "Int32",
    "Int64",
    "UInt8",
    "UInt16",
    "UInt32",
    "UInt64",
  ]
) {
  imports.set(0x730, "_$ss" + type.length + type + "VMn");
  check(type + "/String");
}
imports.set(0x730, "$ss6UInt64VMa");
check("/String");
imports.set(0x730, "reloc._$s12CoreGraphics7CGFloatVMn");
rel(0x414, 0x500);
rel(0x42c, 0x560);
check("Self/CGFloat");
word(0x704, 0x100000); // Unresolved chained pointer with plausible low bits
check("Self/");
check("Self/", false, 0x280); // Off by the image base
word(0x700, 0x180);
check("Self/CGFloat", false, 0x280);
word(0x704, 0x80100000);
check("Self/", false, 0x280); // Bind
word(0x700, 0x280);
word(0x704, 0);
bytes[0x565] = 65; // Symbolic type followed by a suffix
check("Self/");
bytes[0x565] = 0;
rel(0x41c, 0x510); // Right spelling, wrong protocol
check("Self/");
rel(0x428, 0x600); // Two conflicting substitutions for ID
check("/");
// A second protocol can use the same name on the same owner.
text(0x530, "$s1A1PP");
rel(0x41c, 0x530);
imports.set(0x720, "_$s1A1PMp");
imports.set(0x728, "_$s1A1PP4code2IDQzvgTq");
check("Self/CGFloat");
text(0x530, "$s1A1QP");
check("Self/");
text(0x530, "$sSl");
text(0x610, "Index");
rel(0x428, 0x610);
rel(0x42c, 0x550);
imports.set(0x720, "_$sSlMp");
imports.set(0x728, "_$sSl8endIndex0B0QzvgTq");
check("Self/String");
text(0x530, "$sSt");
text(0x610, "Element");
text(0x550, "Si");
imports.set(0x720, "_$sStMp");
imports.set(0x728, "_$sSt4next7ElementQzSgyFTq");
check("Self/Int?");
text(0x530, "$sST"); // Sequence and IteratorProtocol both declare Element
check("Self/");
text(0x530, "$sSt");
text(0x550, "x"); // Unspecialized generic parameter
check("Self/");
word(0x420, 0xffffffff);
check("/");
word(0x420, 1);
word(0x424, 0);
check("/");
