// Exact symbols must outrank covering sections, while unrelated symbols from
// a backend returning its full table must never name the queried address.
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
let lookups = 0;
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      if (command === "fdj @ 0x1000") {
        return JSON.stringify({
          name: "section.9.__DATA.__data",
          addr: 0x1000,
        });
      }
      if (command === "fdj @ 0x2000") {
        return JSON.stringify({ name: "sym.wrong", addr: "0x1000" });
      }
      if (command === "fdj @ 0x5000") {
        return JSON.stringify([
          { name: "sym.imp.earlier", addr: 0x4ff0 },
          { name: "sym.first", addr: 0x5000 },
          { name: "sym.imp.exact", addr: 0x5000 },
        ]);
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
  }),
);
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
if (
  client.getFlagAt(0x5000)?.name !== "sym.imp.exact" ||
  client.getNameAt(0x5000) !== "sym.imp.exact"
) {
  throw Error("flag and symbol lookups disagree on the exact import");
}
const covering = client.getFlagAt(0x3004);
if (covering?.addr !== 0x3000 || covering.size !== 16) {
  throw new Error("covering symbol extent was lost from flag metadata");
}
for (
  const [lang, name] of [["dalvik", "LExample;.method.work()V"], [
    "cil",
    "Example.Work():void",
  ]]
) {
  const calls: string[] = [];
  const reader = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        calls.push(command);
        if (command === "ij") return JSON.stringify({ bin: { lang } });
        if (command.startsWith("isj. @")) {
          return JSON.stringify({ name, vaddr: 0x1000, size: 8 });
        }
        if (command === "fdj @ 0x1004") {
          return JSON.stringify({ addr: 0x1000, name: "obj.code" });
        }
        return "";
      },
    }),
  );
  const method = (addr: number) =>
    lang === "dalvik"
      ? reader.getJavaMethodAt(addr)
      : reader.getCSharpMethodAt(addr);
  if (method(0x1000) !== name || method(0x1004) !== undefined) {
    throw Error(lang + " assigned method metadata to an interior address");
  }
  if (
    reader.getFlagAt(0x1004)?.size !== 8 ||
    calls.filter((c) => c === "isj. @ 0x1004").length !== 1
  ) {
    throw Error(lang + " lost the cached covering symbol");
  }
}
console.log("symbol-address: all assertions passed");

{
  const reader = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command === "ij") {
          return JSON.stringify({ bin: { lang: "c", arch: "arm", bits: 64 } });
        }
        if (command === "CC. @ 0x3000") {
          return "Method: [Example.dll] public Example.Scale(this;float:a,int:n,double:b,float&:outValue,Point:p,int:last):float";
        }
        return "";
      },
    }),
  );
  reader.getCallConventionRegs = () => ({
    args: ["x0", "x1", "x2", "x3"],
    ret: "x0",
  });
  const sig = reader.getFunctionSignature(0x3000);
  if (
    sig?.args?.map((a) => a.cc).join() !== "x0,s0,x1,d1,x2,a5,a6" ||
    sig?.reflowReturnRegister !== "s0"
  ) throw Error("IL2CPP bank placement " + JSON.stringify(sig));
}
