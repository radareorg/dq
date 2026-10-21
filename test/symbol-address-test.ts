// Exact symbols must outrank covering sections, while unrelated symbols from
// a backend returning its full table must never name the queried address.
export {};
(globalThis as any).r2 = {
  cmd(command: string) {
    if (command === "fdj @ 0x1000") {
      return JSON.stringify({ name: "section.9.__DATA.__data", addr: 0x1000 });
    }
    if (command.startsWith("isj @")) {
      return JSON.stringify([
        { name: "unrelated", flagname: "sym.unrelated", vaddr: 0x500 },
        { name: "counter", flagname: "obj.counter", vaddr: 0x1000 },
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
console.log("symbol-address: all assertions passed");
