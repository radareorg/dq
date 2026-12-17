import { Radare2Client } from "../src/r2/Radare2Client.ts";

const name = "main.identity[go.shape.int]";
let args = [".dict", "v", "~r0", "~r1"];
(globalThis as any).r2 = {
  cmd(command: string) {
    if (command === "ij") {
      return JSON.stringify({ bin: { arch: "arm", lang: "go", bits: 64 } });
    }
    if (command === "i:go json") {
      return JSON.stringify({ functions: [{ addr: "0x1000", name }] });
    }
    if (command === "afsj @ 0x1000") {
      return JSON.stringify({
        name,
        ret: "void",
        argc: args.length,
        args: args.map((name) => ({ name })),
      });
    }
    return "";
  },
};
const signature = new Radare2Client().getFunctionSignature(0x1000);
if (
  signature?.ret !== null || signature.argc !== 2 ||
  signature.args?.map((arg) => arg.name).join() !== ".dict,v"
) throw Error("Go result slots must not become arguments or imply void");
args = ["v"];
if (new Radare2Client().getFunctionSignature(0x1000)?.ret !== "void") {
  throw Error("Lost an explicit Go void return");
}
console.log("PASS Go DWARF result slots and void functions");
