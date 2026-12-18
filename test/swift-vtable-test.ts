import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

GlobalConfig.set("lang", "swift");
const profile = {
  alias_info: [["A0", "x0"], ["R0", "x0"], ["PC", "pc"], ["SP", "sp"], [
    "LR",
    "x30",
  ]].map(([role_str, reg]) => ({ role_str, reg })),
  reg_info: ["x0", "x20", "x30", "pc", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
};
function method(owner: string, addr: number, swiftSlot: number) {
  const name = "func." + addr.toString(16);
  return { addr, swiftSlot, name, flag: "method." + owner + "." + name };
}
const child = method("A.Child", 0x1100, 10);
function relative(addr: number, swiftRelativeSlot: number) {
  return {
    ...method("A.Base", addr, 1),
    swiftSlot: undefined,
    swiftRelativeSlot,
  };
}
const classes = [{
  classname: "A.Base",
  lang: "swift",
  methods: [
    method("A.Base", 0x1000, 10),
    method("A.Base", 0x1000, 11),
    method("A.Base", 0x1200, 12),
    method("A.Base", 0x1400, -1),
    relative(0x1500, 0),
    relative(0x1500, 1),
    relative(0x1600, -1),
    { ...relative(0x1700, 1), swiftSlot: 10 },
  ],
}, {
  classname: "A.Child",
  lang: "swift",
  methods: [
    { ...child, swiftOverride: "A.Base" },
    { ...method("A.Child", 0x1200, 12), swiftOverride: "A.Base" },
    { ...method("A.Child", 0x1300, 13), flags: ["static constructor"] },
    { ...relative(0x1800, 1), swiftOverride: "A.Base" },
  ],
}];
for (const reverse of [false, true]) {
  if (reverse) {
    classes.reverse();
    for (const c of classes) c.methods.reverse();
  }
  const context = new MetadataContext({
    cmd: (command: string) =>
      command === "icj" ? JSON.stringify(classes) : "[]",
  } as any);
  context.beginInvocation();
  const client = new Radare2Client(context);
  function render(
    addr: number,
    name = "sym.func." + addr.toString(16),
    aliases: string[] = [],
  ) {
    const fn = { addr, name, size: 4, callconv: "swift" };
    const ops = [{
      addr,
      size: 4,
      type: "ret",
      opcode: "ret",
      esil: "x30,pc,=",
    }];
    const host = {
      getRegisterProfile: () => profile,
      getClassFacts: () => client.getClassFacts(),
      getMangledNames: () => aliases,
      getMangledName: () => aliases[0],
      getFunctions: () => [fn],
      getFunctionCFG: () => ({ blocks: [{ addr, ops, succs: [] }] }),
      getCallConventionRegs: () => ({ args: ["x0"], ret: "x0", self: "x20" }),
      getFunctionSignature: () => ({ args: [] }),
      getFunctionVars: () => [],
      getComments: () => [],
      getStrings: () => [],
      getStructsJson: () => [],
      getEnumsJson: () => ({}),
    };
    const ir = new IRBuilder(host as any, "swift").buildIRForFunctionAt(addr)!;
    const node = new Structurer(host as any).structure(ir);
    return new SwiftCodeGenerator().generateFunction(node);
  }
  const unique = render(0x1100, child.flag);
  if (
    !unique.includes("extension A.Child") ||
    !unique.includes("Vtable A.Child[10] overrides A.Base") ||
    !unique.includes("func func_1100(")
  ) throw Error(unique);
  const shared = render(0x1200);
  const aliases = ["_$s1A4BaseC5valueyS2iF", "_$s1A5ChildC5valueyS2iF"];
  const named = render(
    0x1200,
    "method.A.Base.func.1200",
    reverse ? aliases.reverse() : aliases,
  );
  if (
    named.includes("extension ") || !named.includes("func func_1200(") ||
    !aliases.every((alias) => named.includes(alias)) ||
    !named.includes("-> Int {")
  ) throw Error(named);
  const conflict = ["_$s1A4BaseC5valueyS2iF", "_$s1A5ChildC5valueySbSiF"];
  const untyped = render(
    0x1200,
    "method.A.Base.func.1200",
    reverse ? conflict.reverse() : conflict,
  );
  if (/-> (Int|Bool) \{/.test(untyped)) throw Error(untyped);
  if (
    shared.includes("extension ") || !shared.includes("Vtable A.Base[12]") ||
    !shared.includes("Vtable A.Child[12] overrides A.Base")
  ) throw Error(shared);
  const same = render(0x1000);
  if (
    !same.includes("Vtable A.Base[10]") ||
    !same.includes("Vtable A.Base[11]") ||
    same.includes("extension ")
  ) throw Error(same);
  const metatype = render(0x1300);
  const runtime = render(0x1500);
  if (
    !runtime.includes("Vtable A.Base[relative 0]") ||
    !runtime.includes("Vtable A.Base[relative 1]") ||
    runtime.includes("extension ") ||
    !render(0x1800).includes("Vtable A.Child[relative 1] overrides A.Base")
  ) throw Error(runtime);
  if (!metatype.includes("static func func_1300(")) throw Error(metatype);
  if (
    [0x1400, 0x1600, 0x1700].some((addr) => render(addr).includes("Vtable")) ||
    !render(0x1100, "renamed").includes("func renamed(")
  ) {
    throw Error("invalid slot or overwritten user name");
  }
}
