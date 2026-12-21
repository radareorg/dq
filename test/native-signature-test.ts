import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { NativeSourcePrototype } from "../src/r2/NativePrototype.ts";
const commands: string[] = [];
let source = "long dbg.apply_block (LongTransform transform, long value);";
let sourceFile: string | undefined = "callable-objc.m";
let params = ["x0", "x1", "x2", "x3"];
let typeStore = "typedef.LongTransform=BlockHeader *\n";
let functionTypes: NativeSourcePrototype[] = [];
const pipe = {
  fload: () => "",
  cmd: (command: string) => {
    commands.push(command);
    if (command === "ij") {
      return JSON.stringify({ bin: { arch: "arm", lang: "objc", bits: 64 } });
    }
    if (command === "afsj @ 0x1000") {
      return JSON.stringify({ name: "dbg.apply_block", ret: "void", args: [] });
    }
    if (command === "afij @ 0x1000") {
      return JSON.stringify([{
        addr: 4096,
        name: "dbg.apply_block",
        file: sourceFile,
        signature: source,
      }]);
    }
    if (command === "afcrj @ 0x1000") {
      return JSON.stringify({ ret: "x0", args: params });
    }
    if (command === "k anal/types/*") {
      return typeStore;
    }
    if (command === "tfj") return JSON.stringify({ types: functionTypes });
    if (command === "tj") {
      return JSON.stringify({ types: [{ type: "long", size: 64 }] });
    }
    if (command === "CCj") return "[]";
    return "";
  },
};
function signature() {
  const sig = new Radare2Client(new MetadataContext(pipe)).getFunctionSignature(
    4096,
  );
  if (!sig) throw Error("missing signature");
  return sig;
}
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const restored = signature();
if (!restored.args) throw Error("missing native parameters");
assert(
  "native source prototype restores an optimized-away typed block parameter",
  restored.args.length === 2 && restored.args[0].name === "transform" &&
    restored.args[0].type === "LongTransform" && restored.args[0].cc === "x0",
);
assert(
  "native source prototype preserves exact integer result and argument storage",
  restored.ret === "long" && restored.args[1].name === "value" &&
    restored.args[1].cc === "x1" &&
    restored.reflowNativeSourceSignature === true,
);
assert(
  "native source lookup is anchored to code address",
  commands.includes("afij @ 0x1000"),
);
sourceFile = undefined;
assert(
  "missing source provenance retains machine signature",
  signature().reflowNativeSourceSignature ===
    undefined,
);
sourceFile = "callable-objc.m";
source = "double dbg.apply_block (LongTransform transform, double value);";
assert(
  "floating argument banks remain outside GPR-only source overlay",
  signature().reflowNativeSourceSignature ===
    undefined,
);
source = "long dbg.apply_block (LongTransform transform, long value);";
params = ["x0"];
assert(
  "missing ABI storage does not invent additional argument registers",
  signature().reflowNativeSourceSignature ===
    undefined,
);
params = ["x0", "x1", "x2", "x3"];
sourceFile = undefined;
source =
  "dbg.AddCapture::operator()(long) const (AddCapture const *this, long value);";
typeStore += "fcnlink.00001000=AddCapture_operator_long_const\n";
functionTypes = [{
  name: "AddCapture_operator_long_const",
  ret: "long",
  args: [{ name: "this", type: "AddCapture const *" }, {
    name: "value",
    type: "long",
  }],
}];
const linked = new Radare2Client(new MetadataContext(pipe));
const startCommands = commands.length;
assert(
  "exact address link resolves sanitized C++ type key without name guessing",
  linked.getFunctionType(4096)?.ret === "long",
);
const linkedSignature = linked.getFunctionSignature(4096);
assert(
  "exact DWARF type link restores source signature when afij omits result type",
  linkedSignature?.ret === "long" &&
    linkedSignature.args?.[0]?.type === "AddCapture const *" &&
    linkedSignature.reflowNativeSourceSignature === true,
);
linked.getTypeAlias("LongTransform");
assert(
  "typedef and exact function-link lookups share one fixed store snapshot",
  commands.slice(startCommands).filter((cmd) => cmd === "k anal/types/*")
    .length === 1,
);

functionTypes = [{
  name: "send_log",
  ret: "int",
  args: [{ name: "level", type: "int" }, { name: "...", type: "..." }],
}];
const imports = new Radare2Client(new MetadataContext(pipe));
assert(
  "an import without afcfj retains the type database ellipsis",
  imports.getCallableSignature("sym.imp._send_log")?.args?.[1].type === "...",
);
assert(
  "an ordinary symbol cannot inherit an unrelated import signature",
  !imports.getCallableSignature("sym._send_log"),
);
