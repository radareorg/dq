import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
let scalar = "i32";
const pipe = {
  fload: () => "",
  cmd(command: string) {
    if (command === "ij") {
      return JSON.stringify({
        bin: { lang: "rust", bits: 64 },
      });
    }
    if (command === "?v sym.sample::step") return "0x1000";
    if (command === "k anal/types/*") return "fcnlink.1000=sample_step\n";
    if (command === "tfj") {
      return JSON.stringify({
        types: [{
          name: "sample_step",
          ret: scalar,
          args: [{ name: "value", type: scalar }],
        }],
      });
    }
    if (command === "afsj @ 0x1000") {
      return JSON.stringify({
        name: "dbg.sample::step",
        ret: "void",
        args: [{ name: "arg1", type: "int64_t" }],
      });
    }
    if (command === "afij @ 0x1000") {
      return JSON.stringify([{
        addr: 4096,
        name: "dbg.sample::step",
        file: "sample.rs",
      }]);
    }
    if (command === "afcrj @ 0x1000") {
      return JSON.stringify({
        ret: "x0",
        args: ["x0", "x1"],
      });
    }
    return "";
  },
};
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
const client = new Radare2Client(new MetadataContext(pipe));
const signature = client.getFunctionSignature(4096);
assert(
  "Rust function parameters use exact address-bound DWARF types and names",
  signature?.reflowExactSignature === true &&
    signature.args?.[0].name === "value" &&
    signature.args[0].type === "int32_t" &&
    signature.reflowDisplayName === "dbg.sample::step",
);
const call = client.getCallableSignature("sym.sample::step");
assert(
  "Rust call prototypes use the source arity and normalized scalar widths",
  call?.return === "int32_t" && call.args?.length === 1 &&
    call.args[0].type === "int32_t" && call.name === "sample::step",
);
scalar = "i128";
assert(
  "multiword Rust arguments do not inherit single-register prototypes",
  !new Radare2Client(new MetadataContext(pipe)).getCallableSignature(
    "sym.sample::step",
  ),
);
