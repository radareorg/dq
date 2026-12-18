import type { CPlusPlusClassFact } from "../../src/semantics/CPlusPlusTypes.ts";

// Synthetic reflection descriptor, records and symbolic type references.
// The two-child tuple uses a substitution for its second element.
export function recursiveDescriptor(packed: boolean, change = "") {
  const name = "Cases.Form";
  const bytes = new Uint8Array(0x400);
  const view = new DataView(bytes.buffer);
  const relative = (at: number, target: number) =>
    view.setInt32(at, target - at, true);
  function symbol(at: number) {
    bytes[at] = 1;
    relative(at + 1, 0x200);
  }
  relative(0, 0x100);
  symbol(0x100);
  bytes[8] = 3;
  bytes[10] = 12;
  bytes[12] = 3;
  const types = ["Swift.Int", "(" + name + ")", "(Swift.Int, " + name + ")"];
  const fact: CPlusPlusClassFact = {
    name,
    swiftKind: "enum",
    methods: [],
    bases: [],
    vtables: [],
    fields: ["item", "delta", "times"].map((name, i) => {
      const r = 16 + i * 12;
      bytes[r] = i === 0 && !packed ? 0 : 1;
      relative(r + 4, 0x120 + i * 32);
      relative(r + 8, 0x240 + i * 8);
      return { name, type: types[i], swiftRecord: 0x3000 + r };
    }),
  };
  bytes.set([83, 105, 0], 0x120);
  symbol(0x140);
  bytes.set([95, 65, 65, 116, 0], 0x145);
  if (change.startsWith("triple")) {
    fact.fields[1].type = "(" + [name, name, name].join(", ") + ")";
    bytes.set([95, 65, change === "triple-bad" ? 51 : 50, 65, 116, 0], 0x145);
  }
  bytes.set([83, 105, 95], 0x160);
  symbol(0x163);
  bytes.set([116, 0], 0x168);
  if (change === "owner") relative(0x141, 0x204);
  if (change === "child") relative(0x164, 0x204);
  if (change === "flag") bytes[28] = 0;
  if (change === "repeat") bytes[0x147] = 66;
  if (change === "ref") bytes[0x163] = 2;
  if (change === "scalar") bytes[0x121] = 100;
  const readHex = (addr: number, n: number) => {
    const start = addr - 0x3000;
    if (
      start < 0 || start + n > bytes.length ||
      change === "truncated" && start === 0x140
    ) return "";
    return Array.from(
      bytes.slice(start, start + n),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
  };
  return { fact, readHex };
}
