// Resolve Mach-O __cfstring records to their byte or UTF-16 backing strings.

export {};

const responses = new Map<string, string>();
const commandCounts = new Map<string, number>();
(globalThis as any).r2 = {
  cmd(command: string) {
    const key = command.trim();
    commandCounts.set(key, (commandCounts.get(key) ?? 0) + 1);
    return responses.get(key) ?? "";
  },
};

responses.set(
  "iSj",
  JSON.stringify([
    { name: "12.__DATA.__cfstring", vaddr: 0x1000, vsize: 0x60 },
    { name: "3.__TEXT.__cstring", vaddr: 0x2000, vsize: 0x100 },
  ]),
);
responses.set("ij", JSON.stringify({ bin: { bits: 64 } }));
responses.set(
  "pv8j 4 @ 0x1000",
  JSON.stringify([
    { value: 0 },
    { value: 0x7c8 },
    { value: 0x2000 },
    { value: 7 },
  ]),
);
responses.set(
  "pxj 7 @ 0x2000",
  JSON.stringify([118, 111, 108, 116, 97, 103, 101]),
);
responses.set(
  "pv8j 4 @ 0x1020",
  JSON.stringify([
    { value: 0 },
    { value: 0x7d0 },
    { value: 0x3000 },
    { value: 7 },
  ]),
);
responses.set(
  "pxj 14 @ 0x3000",
  JSON.stringify([37, 0, 46, 0, 49, 0, 102, 0, 32, 0, 176, 0, 67, 0]),
);
responses.set(
  "pv8j 4 @ 0x1040",
  JSON.stringify([
    { value: 0 },
    { value: 0x7c8 },
    { value: 0x4000 },
    { value: 3 },
  ]),
);
responses.set("pxj 3 @ 0x4000", JSON.stringify([65, 0, 66]));

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const client = new Radare2Client();
assert(
  "64-bit ASCII CFString resolves through its backing cstring",
  client.getCFStringAt(0x1000) === "voltage",
);
assert(
  "UTF-16 CFString decodes its exact code-unit payload",
  client.getCFStringAt(0x1020) === "%.1f °C",
);
assert(
  "CFString length preserves embedded NUL bytes",
  client.getCFStringAt(0x1040) === "A\0B",
);

client.getCFStringAt(0x1000);
client.getCFStringAt(0x1020);
client.getCFStringAt(0x1040);
assert(
  "CFString records and backing strings are cached",
  commandCounts.get("pv8j 4 @ 0x1000") === 1 &&
    commandCounts.get("pxj 7 @ 0x2000") === 1 &&
    commandCounts.get("pv8j 4 @ 0x1020") === 1 &&
    commandCounts.get("pxj 14 @ 0x3000") === 1 &&
    commandCounts.get("pv8j 4 @ 0x1040") === 1 &&
    commandCounts.get("pxj 3 @ 0x4000") === 1,
);
assert(
  "misaligned addresses inside __cfstring are ignored",
  client.getCFStringAt(0x1008) === undefined &&
    !commandCounts.has("pv8j 4 @ 0x1008"),
);
assert(
  "addresses outside __cfstring are ignored",
  client.getCFStringAt(0x1060) === undefined &&
    !commandCounts.has("pv8j 4 @ 0x1060"),
);
