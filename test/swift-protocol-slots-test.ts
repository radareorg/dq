import { Structurer } from "../src/analysis/Structurer.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode } from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { swiftWitnesses } from "../src/r2/SwiftWitnesses.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

function check(ok: unknown, what: string) {
  if (!ok) throw Error(what);
}

// Two adjacent 16-byte conformances. The second uses indirect references
// to both descriptors. Their method witnesses share an implementation.
const sections = [
  { name: "0.__TEXT.__text", vaddr: 0x100, paddr: 0x100, size: 0x80 },
  { name: "1.__TEXT.__const", vaddr: 0x200, size: 0x20 },
  { name: "2.__TEXT.__swift5_proto", vaddr: 0x300, size: 8 },
  { name: "3.__TEXT.__constg_swiftt", vaddr: 0x400, size: 0x80 },
  { name: "4.__DATA_CONST.__const", vaddr: 0x500, size: 0x40 },
  { name: "5.__DATA_CONST.__got", vaddr: 0x600, size: 0x10 },
];
const classes = ["A.S", "A.T", "A.P"].map((classname, i) => ({
  classname,
  addr: [0x440, 0x460, 0x400][i],
  lang: "swift",
  attr: [i === 2 ? "interface" : "struct"],
}));
const bytes = new Uint8Array(0x700);
const view = new DataView(bytes.buffer);
const word = (at: number, x: number) => view.setInt32(at, x, true);
const rel = (at: number, to: number) => word(at, to - at);
const read = (at: number, n: number) => bytes.subarray(at, at + n);
const fixups = new Map([[0x600, 0x400], [0x608, 0x460], [0x538, 0x110]]);
const scan = () =>
  swiftWitnesses(
    sections,
    () => classes,
    read,
    () => undefined,
    (at) => fixups.get(at),
  );
word(0x400, 0x10043);
word(0x40c, 1); // skip one generic signature record
word(0x410, 3);
word(0x424, 7); // associated type, no method
word(0x42c, 0x13); // instance getter
word(0x434, 0x31); // async instance method
rel(0x300, 0x200);
rel(0x304, 0x210);
rel(0x200, 0x400);
rel(0x204, 0x440);
rel(0x208, 0x500);
rel(0x210, 0x601);
rel(0x214, 0x608);
rel(0x218, 0x520);
word(0x21c, 8);
word(0x500, 0x200);
word(0x510, 0x100);
word(0x518, 0x110);
word(0x520, 0x210);
word(0x530, 0x120);
word(0x538, 0x110);
word(0x53c, 0x80000000); // encoded, only the rebase identifies the method
word(0x600, 0x400);
word(0x604, 0x100000);
word(0x608, 0x460);

for (const reverse of [false, true]) {
  if (reverse) {
    classes.reverse();
    rel(0x300, 0x210);
    rel(0x304, 0x200);
  }
  const index = scan();
  const getter = index.slots.get(0x100)?.[0];
  const methods = index.slots.get(0x110);
  check(!index.size && index.slots.size === 3, "invented named requirement");
  check(
    getter?.kind === "getter" && getter.instance && !getter.async &&
      getter.slot === 2 && getter.owner === "A.S" && getter.protocol === "A.P",
    "wrong getter identity",
  );
  check(
    methods?.length === 2 && methods.every((m) =>
      m.async && m.kind === "method" && m.slot === 3
    ) &&
      methods.map((m) => m.owner).sort().join() === "A.S,A.T",
    "lost alias",
  );
}
for (
  const [at, value, addr] of [
    [0x500, 0x210, 0x100], // another conformance's table
    [0x410, 257, 0x100], // unbounded requirement count
    [0x400, 0x51, 0x100], // wrong descriptor kind
    [0x40c, 8, 0x100], // requirements outside descriptor section
    [0x20c, 0x100, 0x100], // conditional conformance
    [0x510, 0x180, 0x180], // outside text
    [0x434, 7, 0x110], // non-callable role
    [0x214, 0, 0x110], // incomplete alias set
    [0x508, 0x100, 0x100], // shared with unknown requirement
  ]
) {
  const saved = view.getInt32(at, true);
  word(at, value);
  check(!scan().slots.has(addr), "invalid metadata at " + at.toString(16));
  word(at, saved);
}
for (
  const [at, value] of [[0x538, 0x118], [0x53c, 0xc0000000], [0x600, 0x420]]
) {
  const saved = view.getInt32(at, true);
  word(at, value);
  check(
    scan().slots.get(0x110)?.length === 1,
    "stale or bound pointer at " + at,
  );
  word(at, saved);
}
check(
  !swiftWitnesses(
    sections,
    () => classes,
    (at, n) => read(at, at === 0x600 ? n - 1 : n),
    () => undefined,
  ).slots.size,
  "truncated indirect table",
);
check(
  !swiftWitnesses(
    sections,
    () => classes,
    read,
    (at) => at === 0x510 ? "reloc.external" : undefined,
  ).slots.has(0x100),
  "imported slot mistaken for local code",
);

const context = new MetadataContext({
  cmd(command: string) {
    if (command === "iSj") return JSON.stringify(sections);
    if (command === "icj") return JSON.stringify(classes);
    if (command === "irj") {
      return JSON.stringify(
        [...fixups].map(([vaddr, addend]) => ({
          type: "SET_64",
          ntype: 0,
          vaddr,
          addend,
        })),
      );
    }
    const m = command.match(/^p8 (\d+) @ (0x[\da-f]+)$/);
    if (m) {
      return [...read(Number(m[2]), Number(m[1]))].map((b) =>
        b.toString(16).padStart(2, "0")
      ).join("");
    }
    return "[]";
  },
} as any);
const client = new Radare2Client(context);
GlobalConfig.set("lang", "swift");
function render(name: string) {
  const fn = new IRFunction(name, 0x110);
  fn.addInstruction(new IRInstruction(0x110, 0x114, IROpcode.Ret), 0x110);
  const node = new Structurer(client).structure(fn);
  return new SwiftCodeGenerator().generateFunction(node);
}
context.beginInvocation();
const output = render("sym.func.110");
check(
  output.includes("2 protocol witnesses") &&
    output.includes("A.S : A.P [slot 3, instance async method]") &&
    output.includes("A.T : A.P [slot 3, instance async method]") &&
    output.includes("func func_110(") && !output.includes("extension "),
  output,
);
check(!render("renamed").includes("Witness for"), "overrode explicit name");
word(0x518, 0x130);
context.beginInvocation();
check(
  client.getSwiftProtocolSlots(0x110).length === 1 &&
    client.getSwiftProtocolSlots(0x130)[0]?.owner === "A.S",
  "stale table",
);
