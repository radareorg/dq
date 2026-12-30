// test/string-at-test.ts
// getStringAt must never report code bytes or binary garbage as strings:
// psj decodes whatever bytes it finds, so a function pointer into __text
// used to come back as a "string" of instruction encodings.

export {};

const responses = new Map<string, string>();
Object.assign(globalThis, {
  r2: {
    cmd: (c: string) => responses.get(c.trim()) ?? "",
  },
});

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// -- looksLikeText -----------------------------------------------------------

// arm64 `paciasp` + prologue bytes rendered as latin-1, as psj returns them.
const codeBytes = "#Õüoº©úg©";
assert("rejects instruction bytes", !Radare2Client.looksLikeText(codeBytes));
assert("rejects 0xff filler", !Radare2Client.looksLikeText("ÿÿÿ"));
assert("rejects empty", !Radare2Client.looksLikeText(""));
assert("accepts plain ascii", Radare2Client.looksLikeText("COLUMNS"));
assert(
  "accepts text with newlines and sparse utf8",
  Radare2Client.looksLikeText("usage: ls [-@ABC]\nétape"),
);

// -- getStringAt -------------------------------------------------------------

responses.set(
  "irj",
  JSON.stringify([
    { vaddr: 0x100008010, type: "SET_64", ntype: 0, addend: 0x100004a73 },
    { vaddr: 0x100008018, name: "table" },
  ]),
);
responses.set("izj", "[]");

// A function address: psj happily decodes the prologue, but the section
// says it is code, so no string may be reported.
responses.set(
  "psj @ 0x100000a74",
  JSON.stringify({
    string: "ls -la",
    offset: 0x100000a74,
    section: "0.__TEXT.__text",
    type: "ascii",
  }),
);
assert(
  "code section is never a string",
  new Radare2Client().getStringAt(0x100000a74) === null,
);

// Firmware can mix strings and instructions in the same section. At a
// Thumb entry plus one, the high byte of bx lr (70 47) looks like "G".
for (
  const [offset, section, string, expected] of [
    [0x4101, ".text", "G", null],
    [0x4200, "2..text.startup", "HAPP", null],
    [0x4300, ".text", "message", "message"],
    [0x4401, ".rodata", "G", "G"],
  ] as const
) {
  responses.set(
    "psj @ 0x" + offset.toString(16),
    JSON.stringify({ offset, section, string, type: "ascii" }),
  );
  responses.set(
    "afij @ 0x" + offset.toString(16),
    JSON.stringify(offset === 0x4200 ? [{ addr: offset, name: "work" }] : []),
  );
  assert(
    "text evidence at " + offset,
    (new Radare2Client().getStringAt(offset)?.string ?? null) === expected,
  );
}

// Garbage bytes in a data section fail the printability gate.
responses.set(
  "psj @ 0x100008000",
  JSON.stringify({
    string: codeBytes,
    offset: 0x100008000,
    section: "9.__DATA.__const",
    type: "ascii",
  }),
);
assert(
  "unprintable data is not a string",
  new Radare2Client().getStringAt(0x100008000) === null,
);

for (const offset of [0x100008010, 0x100008018]) {
  responses.set(
    "psj @ 0x" + offset.toString(16),
    JSON.stringify({ string: "sJ", section: "5.__DATA_CONST.__const", offset }),
  );
  assert(
    "printable relocation bytes do not replace a table address",
    new Radare2Client().getStringAt(offset) === null,
  );
}
// A genuine cstring passes through untouched.
responses.set(
  "psj @ 0x100004a00",
  JSON.stringify({
    string: "COLUMNS",
    offset: 0x100004a00,
    section: "3.__TEXT.__cstring",
    type: "ascii",
  }),
);
assert(
  "real cstring survives",
  new Radare2Client().getStringAt(0x100004a00)?.string === "COLUMNS",
);

// Short strings that psj misreads as wide ("") still resolve via pszj,
// but only when they read like text.
responses.set(
  "psj @ 0x100004b00",
  JSON.stringify({ string: "", section: "3.__TEXT.__cstring" }),
);
responses.set(
  "pszj @ 0x100004b00",
  JSON.stringify({ string: "AB", offset: 0x100004b00, type: "ascii" }),
);
assert(
  "short string via pszj survives",
  new Radare2Client().getStringAt(0x100004b00)?.string === "AB",
);
responses.set(
  "psj @ 0x100004c00",
  JSON.stringify({ string: "", section: "3.__TEXT.__cstring" }),
);
responses.set(
  "pszj @ 0x100004c00",
  JSON.stringify({ string: "", offset: 0x100004c00, type: "ascii" }),
);
assert(
  "unprintable pszj result is not a string",
  new Radare2Client().getStringAt(0x100004c00) === null,
);

for (const section of ["3.__TEXT.__cstring", "9.__DATA.__const"]) {
  const offset = 0x100004d00;
  const empty = { string: "", offset, length: 0, section };
  responses.set(
    "psj @ 0x100004d00",
    JSON.stringify({ ...empty, type: "ascii" }),
  );
  responses.set(
    "pszj @ 0x100004d00",
    JSON.stringify({ ...empty, type: "unknown" }),
  );
  const value = new Radare2Client().getStringAt(offset);
  assert(
    "empty literals require dedicated string storage in " + section,
    section.endsWith("__cstring") ? value?.string === "" : value === null,
  );
}

// Hermes packs overlapping strings at one address. Operand byte lengths are
// authoritative and must select the exact entry, including the empty string
// that the bin string list deliberately omits.
responses.set(
  "izj",
  JSON.stringify([
    { vaddr: 0x1001f2e2, size: 13, string: "__removeChild" },
    { vaddr: 0x1001f2e2, size: 3, string: "__r" },
  ]),
);
// the string count is part of the loader stamp that keeps izj across calls
responses.set("obj;e io.va;e bin.demangle;izc", "2");
const packedStrings = new Radare2Client();
assert(
  "explicit byte length selects an overlapping packed string",
  packedStrings.getStringAt(0x1001f2e2, 3)?.string === "__r",
);
assert(
  "known zero byte length resolves as the empty string",
  packedStrings.getStringAt(0x1001e7d0, 0)?.string === "",
);

assert(
  "a missing packed length does not resolve to a different overlapping string",
  packedStrings.getStringAt(0x1001f2e2, 4) === null &&
    packedStrings.getStringAt(0x1001f2e2)?.string === "__removeChild",
);

// -- getStringByName ---------------------------------------------------------

responses.set(
  "izj",
  JSON.stringify([
    { vaddr: 0x2000, string: "hello world" },
    null,
    { vaddr: -1, string: "invalid" },
    { vaddr: 0x3000, string: 3 },
    { vaddr: 0x3000, string: "earlier" },
    { vaddr: 0x3000, string: "flagged" },
  ]),
);
responses.set("obj;e io.va;e bin.demangle;izc", "3");
responses.set("?v str.custom", "0x3000");
responses.set(
  "fdj @ 0x3000",
  JSON.stringify({ name: "str.custom", addr: 0x3000 }),
);
const named = new Radare2Client();
assert(
  "a str name resolves through the flag of that name",
  named.getStringByName("str.custom") === "flagged",
);
assert(
  "a str name resolves through the symbol r2 derives from the text",
  named.getStringByName("str.hello_world") === "hello world",
);
assert(
  "an unknown str name resolves to nothing",
  named.getStringByName("str.missing") === undefined,
);
assert(
  "only valid string rows contribute to the index",
  named.getStrings().length === 3,
);
