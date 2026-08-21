// Resolve Mach-O selector-reference slots to their method-name strings.

export {};

const responses = new Map<string, string>();
let pointerReads = 0;
(globalThis as any).r2 = {
  cmd(command: string) {
    const key = command.trim();
    if (key.startsWith("pv8j")) pointerReads++;
    return responses.get(key) ?? "";
  },
};

responses.set(
  "iSj",
  JSON.stringify([
    { name: "14.__DATA.__objc_selrefs", vaddr: 0x1000, vsize: 8 },
    { name: "5.__TEXT.__objc_methname", vaddr: 0x2000, vsize: 0x20 },
  ]),
);
responses.set("ij", JSON.stringify({ bin: { bits: 64 } }));
responses.set("pv8j 1 @ 0x1000", JSON.stringify([{ value: 0x2000 }]));
responses.set(
  "psj @ 0x2000",
  JSON.stringify({
    string: "setObject:forKey:",
    offset: 0x2000,
    section: "5.__TEXT.__objc_methname",
    type: "ascii",
  }),
);

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const client = new Radare2Client();
assert(
  "selector reference dereferences to the method name",
  client.getObjCSelectorAt(0x1000) === "setObject:forKey:",
);
assert(
  "method-name section resolves directly",
  client.getObjCSelectorAt(0x2000) === "setObject:forKey:",
);
client.getObjCSelectorAt(0x1000);
assert("selector lookup is cached", pointerReads === 1);
assert(
  "address outside Objective-C selector metadata is ignored",
  client.getObjCSelectorAt(0x3000) === undefined,
);
