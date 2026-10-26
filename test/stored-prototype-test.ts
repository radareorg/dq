import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
interface Prototype {
  ret: string | null;
  argc: number;
  args: Array<{ name: string; type: string; cc: string }>;
}
function signatureFromHost(prototype: Prototype, language = "c") {
  const context = new MetadataContext({
    cmd(command: string): string {
      if (command.startsWith("afsj ")) return JSON.stringify(prototype);
      if (command === "ij") {
        return JSON.stringify({ bin: { lang: language, bits: 64 } });
      }
      return "[]";
    },
    fload(): string {
      throw Error("this test must not load files");
    },
  });
  return new Radare2Client(context).getFunctionSignature(0x1000);
}
const declared: Prototype = {
  ret: "uint32_t",
  argc: 1,
  args: [{ name: "seed", type: "uint32_t", cc: "rdi" }],
};
if (signatureFromHost(declared).reflowExactSignature !== true) {
  throw Error("stored typed prototype must prevent phantom ESIL arguments");
}
if (signatureFromHost(declared, "").reflowExactSignature !== true) {
  throw Error("a raw native image must honor an explicit stored prototype");
}
if (signatureFromHost(declared, "java").reflowExactSignature) {
  throw Error("native prototype rules must not override managed signatures");
}
if (signatureFromHost({ ...declared, ret: null }).reflowExactSignature) {
  throw Error("analysis-only signature must remain extensible");
}
if (signatureFromHost({ ...declared, argc: 2 }).reflowExactSignature) {
  throw Error("incomplete prototype must remain extensible");
}
console.log(
  "PASS stored native prototypes preserve arity without freezing analysis guesses",
);
