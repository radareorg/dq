// Exact symbols must outrank covering sections, while unrelated symbols from
// a backend returning its full table must never name the queried address.
export {};
let lookups = 0;
(globalThis as any).r2 = {
  cmd(command: string) {
    if (command === "fdj @ 0x1000") {
      return JSON.stringify({ name: "section.9.__DATA.__data", addr: 0x1000 });
    }
    if (command === "fdj @ 0x3004") {
      return JSON.stringify({ name: "obj.table", addr: 0x3000 });
    }
    if (command === "isj. @ 0x3004") {
      return JSON.stringify({
        name: "table",
        flagname: "obj.table",
        vaddr: 0x3000,
        size: 16,
      });
    }
    if (command === "isj") {
      lookups++;
      return JSON.stringify([
        { name: "unrelated", flagname: "sym.unrelated", vaddr: 0x500 },
        { name: "counter", flagname: "obj.counter", vaddr: 0x1000 },
        { name: "function", flagname: "sym.function", vaddr: 0x4000 },
        { name: "import", flagname: "sym.imp.library", vaddr: 0x4000 },
        { name: "other", flagname: "sym.other", vaddr: 0x4000 },
      ]);
    }
    return "";
  },
};
const { Radare2Client } = await import("../src/r2/Radare2Client.ts");
const client = new Radare2Client();
if (client.getNameAt(0x1000) !== "obj.counter") {
  throw new Error("exact object did not outrank its section");
}
if (client.getNameAt(0x2000) !== null) {
  throw new Error("unrelated symbol named an unknown address");
}
if (client.getNameAt(0x3004) !== null) {
  throw new Error("a covering object's entry named an interior address");
}
if (client.getNameAt(0x4000) !== "sym.imp.library" || lookups !== 1) {
  throw new Error("the shared exact-symbol index lost import precedence");
}
const covering = client.getFlagAt(0x3004);
if (covering.addr !== 0x3000 || covering.size !== 16) {
  throw new Error("covering symbol extent was lost from flag metadata");
}
console.log("symbol-address: all assertions passed");
