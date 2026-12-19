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
  const result = new Radare2Client(context).getFunctionSignature(0x1000);
  if (!result) throw Error("missing host prototype");
  return result;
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

let queries = 0;
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      if (command === "afcfj @ 0x2000") {
        queries++;
        return JSON.stringify([{ ret: "void", args: [] }]);
      }
      if (command === "afcfj incomplete") {
        return JSON.stringify([{
          return: "int",
          args: [{ type: "int" }, null, { type: "char *" }],
        }]);
      }
      return "[]";
    },
  }),
);
const byAddress = client.getCallableSignature("", 0x2000);
if (
  byAddress?.return !== "void" || byAddress.args?.length !== 0 ||
  client.getCallableSignature("", 0x2000) !== byAddress || queries !== 1
) {
  throw Error(
    "address-only prototypes should retain a known zero arity and use the cache",
  );
}
if (
  client.getCallableSignature("incomplete") ||
  client.getCallableSignature("missing") ||
  client.getCallableSignature("", -1)
) {
  throw Error("missing or malformed prototypes do not prove an arity");
}
console.log("PASS address-only and malformed callable signatures");

const typed = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      if (command === "tfj") {
        return JSON.stringify({
          types: [
            {
              name: "stored",
              ret: "char *",
              ret_reg: "result",
              args: [{ name: "in", type: "char *", loc: "input" }],
            },
            { name: "invalid", args: [null] },
          ],
        });
      }
      if (command === "afcfj guessed") {
        return JSON.stringify([{
          return: "int",
          args: [{ cc: "input", type: "int" }],
        }]);
      }
      return "[]";
    },
  }),
);
const stored = typed.getFunctionType("sym.imp.stored");
if (
  stored?.ret !== "char *" || stored.ret_reg !== "result" ||
  stored.args?.[0]?.loc !== "input" || stored.reflowInferredSignature
) throw Error("stored locations lost");
if (typed.getFunctionType("invalid")) {
  throw Error("malformed type entered cache");
}
const guessed = typed.getFunctionType("guessed");
if (!guessed?.reflowInferredSignature || guessed.args?.[0].cc !== "input") {
  throw Error("inferred prototype lost its origin or location");
}
console.log("PASS typed prototype cache and inferred fallback");
