import { assemblyView } from "../src/codegen/AssemblyView.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { parseSpecCommand } from "./harness/spec.ts";

function rows(view: string) {
  return view.split("\n").map((line) => {
    const match = /^(\S*)\s+\| (.*?)\s+\|(.*)$/.exec(line);
    if (!match) throw Error(`malformed columns: ${line}`);
    return { addr: match[1], asm: match[2].trim(), code: match[3].trim() };
  });
}
const instructions = [
  { addr: 0x100c, opcode: "late" },
  { addr: 0x1000, opcode: "prologue" },
  { addr: 0x1008, opcode: "absorbed" },
  { addr: 0x1004, opcode: "test" },
  { addr: 0x1010, opcode: "ret" },
  { addr: 0x1004, opcode: "test" },
];
const source = {
  code:
    "int f() {\n    if (x) {\n        return 1;\n    } else {\n        x = 2;\n    }\n}\n",
  addrs: [0x1000, 0x1004, 0x1010, undefined, 0x100c, undefined, 0x1000],
};
const located = rows(assemblyView(source, instructions));
if (
  located.filter((row) => row.code).map((row) => row.code).join("\n") !==
    source.code.trimEnd().split("\n").map((line) => line.trim()).join("\n")
) throw Error("assembly layout changed the source's order or contents");
for (
  const [asm, code] of [["test", "if (x) {"], ["ret", "return 1;"], [
    "late",
    "x = 2;",
  ]]
) {
  if (!located.some((row) => row.asm === asm && row.code === code)) {
    throw Error(`source lost its instruction anchor: ${asm}`);
  }
}
for (const opcode of new Set(instructions.map((inst) => inst.opcode))) {
  if (located.filter((row) => row.asm === opcode).length !== 1) {
    throw Error(`instruction omitted or duplicated: ${opcode}`);
  }
}
if (
  located[0].asm || located.at(-1)!.asm ||
  located.some((row) => row.code === "} else {" && (row.addr || row.asm))
) throw Error("synthetic source lines acquired unrelated assembly");

const unlocated = rows(
  assemblyView({ code: "def f():\n    return 1\n" }, instructions),
);
if (
  unlocated.length !== 5 || unlocated[0].asm !== "prologue" ||
  unlocated[1].code !== "return 1"
) {
  throw Error("backend without locations lost an independent column");
}
const empty = rows(assemblyView({ code: "empty\n" }, []));
if (empty.length !== 1 || empty[0].asm || empty[0].code !== "empty") {
  throw Error("missing disassembly lost source");
}
const longOpcode = "call " + "long_symbol_".repeat(12);
const longView = assemblyView({ code: "first\nsecond\n" }, [
  { addr: 0, opcode: "nop" },
  { addr: 4, opcode: longOpcode },
]).split("\n");
if (
  !longView[1].includes(longOpcode) ||
  longView[0].lastIndexOf("|") !== longView[1].lastIndexOf("|") ||
  !longView[0].startsWith("0x0 ")
) throw Error("long instructions or address zero broke column alignment");

let disassembly: unknown = {
  ops: [
    { addr: 0, disasm: "nop" },
    { offset: 4, opcode: "ret\n\t" },
    { addr: -1, opcode: "invalid" },
    { addr: 8 },
    null,
  ],
};
Object.assign(globalThis, {
  r2: { cmd: () => JSON.stringify(disassembly) },
});
const client = new Radare2Client();
const normalized = client.getFunctionDisassembly(0);
if (
  normalized.length !== 2 || normalized[0].addr !== 0 ||
  normalized[1].addr !== 4 || /[\n\t]/.test(normalized[1].opcode)
) {
  throw Error(
    "disassembly adapter lost compatibility or accepted malformed data",
  );
}
disassembly = {};
if (client.getFunctionDisassembly(0).length) {
  throw Error("missing ops were accepted");
}
if (
  parseSpecCommand(undefined) !== "pdq" || parseSpecCommand("pdqa") !== "pdqa"
) {
  throw Error("integration command selection regressed");
}
for (const invalid of ["pdqa;pdq", "pdqa @ 0", "pdqa foo", false]) {
  let rejected = false;
  try {
    parseSpecCommand(invalid);
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw Error(`invalid integration command accepted: ${invalid}`);
  }
}
console.log(
  "PASS assembly columns, source origins, instruction coverage and command validation",
);
