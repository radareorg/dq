import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { IRConstant, IRInstruction, IROpcode } from "../src/ir/IR.ts";
import type { AnalyzedSignature } from "../src/r2/RadareInterface.ts";
let architecture = "bpf",
  inputs = ["r1", "sp"],
  declared: AnalyzedSignature = { name: "sym.run", args: [] };
const probed: string[] = [];
const pipe = {
  fload: () => "",
  cmd(command: string) {
    // ij only changes with the loaded binary, which the obj stamp names
    if (command === "obj;e io.va;e bin.demangle;izc") return architecture;
    if (command === "ij") {
      return JSON.stringify({ bin: { arch: architecture } });
    }
    if (command === "?v sym.run") return "0x1000";
    if (command.startsWith("afcfj ")) probed.push(command);
    if (command === "afcfj sym.run") return JSON.stringify([declared]);
    if (command === "afij @ 0x1000") {
      return JSON.stringify([{
        addr: 0x1000,
        size: 64,
      }]);
    }
    if (command === "aeafj @ 0x1000") return JSON.stringify({ I: inputs });
    if (command === "afcrj @ 0x1000") {
      return JSON.stringify({
        ret: "r0",
        args: ["r1", "r2", "r3", "r4", "r5"],
      });
    }
    return "";
  },
};
const client = () => new Radare2Client(new MetadataContext(pipe));
function assert(name: string, ok: boolean) {
  if (!ok) throw Error(name);
  console.log(`PASS ${name}`);
}
assert(
  "local BPF arity comes from callee inputs, not caller scratch registers",
  client().getCallableSignature("sym.run")?.args?.length === 1,
);
const local = client().getFunctionType("sym.run");
assert(
  "BPF register evidence limits call operands when applying function types",
  local?.args?.length === 1 && !local.reflowInferredSignature,
);
inputs = ["r3", "sp"];
assert(
  "unused leading BPF slots keep their position",
  client().getCallableSignature("sym.run")?.args?.length === 3,
);
inputs = ["sp"];
assert(
  "local BPF zero-argument callees are distinguishable from unknown imports",
  client().getCallableSignature("sym.run")?.args?.length === 0 &&
    !client().getCallableSignature("sym.imp.external"),
);
declared = {
  name: "sym.run",
  return: "uint32_t",
  args: [{ name: "source", type: "int32_t" }],
};
assert(
  "an existing source prototype wins over inferred BPF inputs",
  client().getCallableSignature("sym.run")?.args?.[0].type ===
    "int32_t",
);
architecture = "arm";
declared = { name: "sym.run", args: [] };
inputs = ["r1"];
assert(
  "BPF input inference is disabled for other architectures",
  !client().getCallableSignature("sym.run")?.return &&
    client().getFunctionType("sym.run")?.reflowInferredSignature === true,
);
probed.length = 0;
architecture = "bpf";
inputs = ["r1"];
const recovery = new CallArgRecovery(client());
const call = new IRInstruction(0x2000, 0x2008, IROpcode.Call, [
  new IRConstant(3, 64),
]);
call.callTarget = "sym.run";
assert(
  "argument recovery prefers the resolved call target over a displayed offset",
  recovery.callParameters(call)?.types.length === 1 &&
    probed[0] === "afcfj sym.run",
);
