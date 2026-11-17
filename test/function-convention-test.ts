import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Decompiler } from "../src/engine/Decompiler.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { Logger } from "../src/utils/Logger.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";

Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}

let dynamic = true, method = true;
const commands: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      commands.push(command);
      if (command.startsWith("afij @")) {
        return JSON.stringify([{
          name: "Widget.read",
          addr: 0x1000,
          size: 4,
          attrs: "PEM",
          calltype: dynamic ? "dyncc::x0!Tx20!Ex21" : "arm64",
        }]);
      }
      if (
        command.startsWith("afchj @")
      ) {
        return '{"args":[],"ret":"x0","rets":["x0"],"roles":{"T":"x20","E":"x21"},"arg_homes":[]}';
      }
      if (
        command.startsWith("afcrj @")
      ) {
        return '{"args":["x0"],"ret":"x0","self":"x19","error":"x22"}';
      }
      if (
        command === "ij"
      ) return '{"bin":{"arch":"arm","bits":64,"lang":"swift"}}';
      if (command === "icj") {
        return JSON.stringify(
          method
            ? [{
              classname: "Widget",
              lang: "swift",
              methods: [{ name: "read()", addr: 0x1000 }],
            }]
            : [],
        );
      }
      if (command.startsWith("afsj @")) return '{"ret":"int","args":[]}';
      if (command.startsWith("agfj @")) {
        return JSON.stringify([{
          blocks: [{
            addr: 0x1000,
            size: 4,
            ops: [{
              addr: 0x1000,
              size: 4,
              type: "ret",
              opcode: "ret",
              esil: "",
            }],
          }],
        }]);
      }
      if (command === "drpj") {
        return JSON.stringify({
          alias_info: [{ role_str: "A0", reg: "x0" }, {
            role_str: "R0",
            reg: "x0",
          }],
          reg_info: ["x0", "x19", "x20", "x21", "x22"].map((name, i) => ({
            name,
            size: 64,
            offset: i * 64,
            type_str: "gpr",
          })),
        });
      }
      return command.startsWith("k ") ? "" : "[]";
    },
  }),
);
const cc = client.getCallConventionRegs(0x1000)!;
const conventionArch = ArchModel.fromRegisterProfile();
conventionArch.applyCallingConvention(["x0"], "x2", "x20", ["x2", "x3"]);
assert(
  "explicit multiword return slots replace the architecture defaults",
  conventionArch.returnValueRegisters().join(",") === "x2,x3",
);
assert(
  "dyncc exposes dedicated receiver, error and return roles",
  cc.self === "x20" && cc.error === "x21" && cc.ret === "x0" &&
    cc.args.length === 0,
);
for (let i = 0; i < 100; i++) client.getCallConventionRegs(0x1000);
assert(
  "convention lookup is cached and never falls back to default afcrj",
  commands.filter((c) => c.startsWith("afchj")).length === 1 &&
    !commands.some((c) => c.startsWith("afcrj")),
);
const engine = new Decompiler(client, "swift");
const instance = engine.decompileAt(0x1000);
assert(
  "verified class owner carries a dedicated Swift receiver",
  instance.ast.receiver?.owner === "Widget" &&
    instance.ast.signature.parameters.some((p) =>
      p.name === "self" && p.storage === "x20"
    ),
);
const code = new SwiftCodeGenerator().generateFunction(instance.ast);
assert(
  "Swift methods render inside an extension without an explicit self parameter",
  code.includes("extension Widget {") && code.includes("func read()") &&
    !code.includes("_ self:"),
);
method = false;
const free = engine.decompileAt(0x1000);
assert(
  "method convention flag alone cannot invent a source owner",
  !free.ast.receiver &&
    !new SwiftCodeGenerator().generateFunction(free.ast).includes("extension "),
);
dynamic = false;
client.invalidateMetadata();
const native = client.getCallConventionRegs(0x1000)!;
assert(
  "named conventions retain explicit self/error registers",
  native.self === "x19" && native.error === "x22" && native.args[0] === "x0",
);

const never = new FunctionNode(
  [0, 1],
  "stop",
  { returnType: { name: "int" }, parameters: [] } as any,
  new BlockNode([0, 1]),
);
never.attributes = functionAttributes("NS");
assert(
  "Swift nonreturning functions use Never and internal linkage",
  new SwiftCodeGenerator().generateFunction(never).startsWith(
    "private func stop() -> Never",
  ),
);
never.attributes = functionAttributes("E");
assert(
  "contiguous allocation does not imply Never or private linkage",
  !/Never|private/.test(new SwiftCodeGenerator().generateFunction(never)),
);

for (const dynamic of [false, true]) {
  const caller = new IRBuilder({
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "A0", reg: "x0" }, {
        role_str: "R0",
        reg: "x0",
      }],
      reg_info: ["x0", "x2", "pc"].map((name, i) => ({
        name,
        size: 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getFunctionAt: (addr: number) => ({
      addr,
      name: "sample",
      size: 8,
      callconv: dynamic ? "dyncc::x2" : "arm64",
    }),
    getFunctionSignature: () => ({ ret: "float", args: [] }),
    getFunctionSummary: (address: number) => ({
      address,
      name: "sample",
      attributes: functionAttributes(""),
      doesNotReturn: false,
      variadic: false,
    }),
    getCallConventionRegs: () => ({
      args: [],
      ret: dynamic ? "x2" : "x0",
      rets: dynamic ? ["x2", "x3"] : ["x0"],
    }),
    getFunctionCFG: () => ({
      blocks: [{
        addr: 0x1000,
        size: 8,
        succs: [],
        ops: [{
          addr: 0x1000,
          size: 4,
          type: "call",
          jump: 0x2000,
          opcode: "bl 0x2000",
          esil: "0x2000,pc,=",
        }, { addr: 0x1004, size: 4, type: "ret", opcode: "ret", esil: "" }],
      }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  } as any).buildIRForFunctionAt(0x1000)!;
  const call = caller.entryBlock.instructions.find((i) => i.isCall())!;
  assert(
    `callee result storage respects ${
      dynamic ? "dynamic" : "named"
    } conventions`,
    dynamic
      ? call.callStorage?.returnRegister === "x2"
      : call.callStorage?.returnRegister === undefined,
  );
  if (dynamic) {
    assert(
      "zero-argument dynamic conventions retain multiple result slots",
      caller.callingConvention?.args.length === 0 &&
        caller.callingConvention.rets?.join(",") === "x2,x3",
    );
  }
}
