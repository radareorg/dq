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
    { name: "__DATA_CONST.__objc_superrefs", vaddr: 0x5000, size: 8 },
    { name: "__DATA.__objc_data", vaddr: 0x6000, size: 0x200 },
    { name: "14.__DATA.__objc_selrefs", vaddr: 0x1000, vsize: 24 },
    { name: "5.__TEXT.__objc_methname", vaddr: 0x2000, vsize: 0x20 },
  ]),
);
responses.set("ij", JSON.stringify({ bin: { bits: 64 } }));
responses.set(
  "fdj @ 0x4000",
  JSON.stringify({
    name: "sym.objc_msgSend_noarg",
    realname: "objc_msgSend$noarg",
  }),
);
responses.set(
  "irj",
  JSON.stringify([
    { type: "SET_64", ntype: 0, vaddr: 0x1008, addend: 0x2000 },
    { type: "SET_64", ntype: 0, vaddr: 0x1010, addend: 0x3000 },
  ]),
);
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
  "preserve the exact selector stub spelling",
  client.getNameAt(0x4000) === "sym.objc_msgSend$noarg",
);
assert(
  "chained selector slots use the loader rebase",
  client.getObjCSelectorAt(0x1008) === "setObject:forKey:",
);
assert(
  "reject unaligned slots and non-method strings",
  client.getObjCSelectorAt(0x1001) === undefined &&
    client.getObjCSelectorAt(0x1010) === undefined,
);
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

responses.set(
  "icj",
  JSON.stringify([
    {
      classname: "Child",
      lang: "objc",
      addr: 0x6100,
      methods: [{ addr: 0x40, name: "init" }, { addr: 0x50, name: "shared" }],
    },
    {
      classname: "Other",
      lang: "objc",
      addr: 0x6200,
      methods: [{ addr: 0x50, name: "shared" }],
    },
  ]),
);
responses.set("pv8j 1 @ 0x5000", JSON.stringify([{ value: 0x6040 }]));
responses.set("pv8j 1 @ 0x6040", JSON.stringify([{ value: 0x6100 }]));
assert(
  "owner must be unique",
  client.getObjCMethodAt(0x40)?.owner === "Child" &&
    !client.getObjCMethodAt(0x50),
);
assert(
  "superref matches the enclosing metaclass",
  client.isObjCSuperRef(0x5000, 0x6100) &&
    !client.isObjCSuperRef(0x5000, 0x6200) &&
    !client.isObjCSuperRef(0x6040, 0x6100),
);
