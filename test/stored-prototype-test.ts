import { Radare2Client } from "../src/r2/Radare2Client.ts";
const client: any = new Radare2Client();
client.getBinLang = () => "c";
client.functionInfoAt = () => [];
client.addressLinkedFunctionType = () => undefined;
const declared = {
  ret: "uint32_t",
  argc: 1,
  args: [{ name: "seed", type: "uint32_t", cc: "rdi" }],
};
if (
  client.overlayNativeSourceSignature(0x1000, declared).reflowExactSignature !==
    true
) {
  throw Error("stored typed prototype must prevent phantom ESIL arguments");
}
const inferred = { ...declared, ret: null };
if (
  client.overlayNativeSourceSignature(0x1000, inferred).reflowExactSignature
) {
  throw Error("analysis-only signature must remain extensible");
}
const incomplete = { ...declared, argc: 2 };
if (
  client.overlayNativeSourceSignature(0x1000, incomplete).reflowExactSignature
) {
  throw Error("incomplete prototype must remain extensible");
}
console.log(
  "PASS stored native prototypes preserve arity without freezing analysis guesses",
);
