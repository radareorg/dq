import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { decompileFunction, Decompiler } from "../src/engine/Decompiler.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { Logger } from "../src/utils/Logger.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { functionArchitecture } from "../src/analysis/FunctionArchitecture.ts";
import { GoKind } from "../src/semantics/GoMetadata.ts";
import { recoverGoValues } from "../src/semantics/GoRecovery.ts";
import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";

Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}

{
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command === "tcck") {
          return [
            "default.cc=amd64",
            "cc.ms.shadow=32",
            ...Array.from(
              { length: 8 },
              (_, i) => `cc.amd64.fparg${i}=vector${i}`,
            ),
          ].join("\n");
        }
        if (command.startsWith("afij @")) {
          const addr = Number(command.split("@")[1]);
          const calltype = addr === 16
            ? "amd64"
            : addr === 32
            ? "ms"
            : "custom";
          return JSON.stringify([{ name: "target", addr, size: 4, calltype }]);
        }
        if (
          command.startsWith("afcrj @")
        ) return '{"args":["first","second","third","fourth"]}';
        return "[]";
      },
    }),
  );
  const caller = new ArchModel().forFunction(client.getCallConventionRegs(16));
  const call = new IRInstruction(0, 4, IROpcode.Call);
  const local = caller.registerVarargs(call);
  assert(
    "the default bank uses the reported floating roles",
    local?.floating[1] === "vector1" && !local.sharedPositions,
  );
  call.callStorage = caller.callStorage(
    client.getCallConventionRegs(32)!,
    false,
    false,
  );
  const callee = caller.registerVarargs(call);
  assert(
    "Win64 shares argument positions and reserves the home area",
    callee?.sharedPositions === true && callee.stackOffset === 32 &&
      callee.floating[1] === "xmm1",
  );
  call.callStorage = caller.callStorage(
    client.getCallConventionRegs(48)!,
    false,
    false,
  );
  assert(
    "unknown callee slots cannot inherit the caller's bank",
    !caller.registerVarargs(call),
  );
}

// Neither a custom argument slot nor an explicitly empty dynamic convention
// should change the register profile used by the next function.
for (
  const [input, other, scratch] of [
    ["x0", "x2", "x1"],
    ["input", "alternate", "scratch"],
  ]
) {
  const builder = new IRBuilder({
    analyzeAll: () => {},
    getRegisterProfile: () => ({
      alias_info: ["A0", "R0"].map((role_str) => ({ role_str, reg: input })),
      reg_info: [input, other, scratch].map((name, i) => ({
        name,
        size: 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getFunctions: () =>
      ["unknown", "custom", "dyncc::"].map((callconv, i) => ({
        addr: (i + 1) * 0x1000,
        size: 8,
        name: callconv,
        callconv,
      })),
    getCallConventionRegs: (addr) =>
      addr === 0x1000
        ? null
        : { args: addr === 0x2000 ? [other] : [], ret: other },
    getEsilFunctionAccess: () => ({ I: [input], R: [input], W: [scratch] }),
    getFunctionCFG: (addr) => ({
      blocks: [{
        addr,
        size: 8,
        succs: [],
        ops: [{
          addr,
          size: 4,
          type: "mov",
          disasm: `mov ${scratch}, ${input}`,
          esil: `${input},${scratch},=`,
        }, { addr: addr + 4, size: 4, type: "ret", disasm: "ret" }],
      }],
    }),
    getComments: () => [],
    getStrings: () => [],
    getFunctionVars: () => [],
    getFunctionTypesJson: () => [],
    getFunctionTypesC: () => "",
    getStructsC: () => "",
    getEnumsC: () => "",
    getEnumsJson: () => [],
    getStructsJson: () => [],
  });
  const args = (...addresses: number[]) =>
    [...builder.buildProgramIR(addresses)].map((fn) =>
      fn.args.map((arg) => arg.ref).join(",")
    );
  assert(
    `profile argument ${input} is independent of function selection order`,
    args(0x1000)[0] === input &&
      args(0x1000, 0x2000, 0x3000).join("|") === `${input}||` &&
      args(0x2000, 0x1000).join("|") === `|${input}` &&
      args(0x3000, 0x1000).join("|") === `|${input}`,
  );
}

// A changing host must not redefine a lifted function halfway through the pipeline.
{
  let reads = 0, conventions = 0;
  const client = {
    isDartSnapshot: () => false,
    getRegisterProfile: () => {
      reads++;
      return {
        alias_info: [
          { role_str: "R0", reg: "default_result" },
          { role_str: "R1", reg: "old" },
          { role_str: "A0", reg: "source" },
          { role_str: "PC", reg: "pc" },
        ],
        reg_info: [
          "source",
          "default_result",
          "old",
          "low",
          "high",
          "status",
          "pc",
        ].map((name, i) => ({
          name,
          size: 64,
          offset: 64 * i,
          type_str: "gpr",
        })),
      };
    },
    getFunctionAt: (addr: number) => ({
      addr,
      name: "example",
      size: 20,
      callconv: "dyncc:example",
    }),
    getFunctionSignature: () => ({ ret: "int", args: [] }),
    getCallConventionRegs: () =>
      ++conventions === 1
        ? { args: [], ret: "low", rets: ["low", "high"], error: "status" }
        : { args: ["source"], ret: "default_result" },
    getFunctionCFG: () => ({
      blocks: [{
        addr: 0x1000,
        size: 20,
        succs: [],
        ops: [
          ...["default_result", "high", "status", "low"].map((name, i) => ({
            addr: 0x1000 + i * 4,
            size: 4,
            type: "mov",
            opcode: "mov " + name + ", " + (i + 3),
            esil: (i + 3) + "," + name + ",=",
          })),
          { addr: 0x1010, size: 4, type: "ret", opcode: "ret", esil: "" },
        ],
      }],
    }),
    getComments: () => [],
    getFunctionVars: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const fn = new IRBuilder(client as unknown as Radare2Client)
    .buildIRForFunctionAt(0x1000)!;

  const passes = GlobalConfig.getString("passes");
  try {
    GlobalConfig.set("passes", "DCE");
    const result = decompileFunction(
      fn,
      client as unknown as Radare2Client,
      "c",
    );
    const live = result.snapshots.get(0x1010)!.regs;
    assert(
      "secondary words and the error register survive dead code elimination",
      live.has("high") && live.has("status") && !live.has("default_result"),
    );
    assert(
      "lifting, optimization and structuring share one convention and register profile",
      reads === 1 && conventions === 1 &&
        result.renderer.generateFunction(result.ast).includes("return 6;"),
    );
  } finally {
    GlobalConfig.set("passes", passes ?? "");
  }
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "normal" }, {
      role_str: "A0",
      reg: "source",
    }],
    reg_info: ["source", "normal", "alternate", "context", "problem"].map((
      name,
      i,
    ) => ({ name, size: 64, offset: i * 64 })),
  });
  const structurer = new Structurer(
    { createArchModel: () => arch } as unknown as Radare2Client,
  );
  const caller = arch.forFunction({ args: ["source"], ret: "normal" });
  const outgoing = caller.callStorage(
    {
      args: ["context"],
      self: "context",
      error: "problem",
      ret: "alternate",
      rets: ["alternate", "source"],
    },
    true,
    false,
  );
  assert(
    "callee roles and result words are local to the call",
    outgoing?.argumentRegisters.length === 1 &&
      outgoing.receiverRegister === "context" &&
      outgoing.errorRegister === "problem" &&
      outgoing.returnRegister === "alternate" &&
      outgoing.returnRegisters?.[1] === "source" &&
      caller.argumentIndex("context") === -1 && !caller.errorRegisterName() &&
      caller.isPrimaryReturnRegister("normal"),
  );
  const body = (reg: string) => {
    const fn = new IRFunction("example", 0x1000, TypeInfo.integer(64));
    fn.addInstruction(
      new IRInstruction(
        0x1000,
        0x1004,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new RegisterExpression(new IRRegister(reg, 64)),
          new ConstantExpression(new IRConstant(12, 64)),
        ),
      ),
      fn.addr,
    );
    fn.addInstruction(new IRInstruction(0x1004, 0x1008, IROpcode.Ret), fn.addr);
    return fn;
  };
  const method = body("alternate");
  method.callingConvention = {
    name: "custom",
    args: [],
    self: "context",
    error: "problem",
    ret: "alternate",
  };
  structurer.structure(method);
  assert(
    "direct structuring uses supplied IR roles",
    structurer.isReturnRegister("alternate") &&
      !structurer.isReturnRegister("normal"),
  );
  structurer.structure(body("normal"));
  assert(
    "a reused structurer starts each function with fresh roles",
    structurer.isReturnRegister("normal") &&
      !structurer.isReturnRegister("alternate"),
  );

  // Direct IR clients may supply the convention only through the host.
  for (const available of [true, false]) {
    let queries = 0;
    const host = {
      createArchModel: () => arch,
      getGoFunctionAt: () => ({ name: "example" }),
      getCallConventionRegs: () => {
        queries++;
        return available ? { args: ["alternate"] } : null;
      },
    } as unknown as Radare2Client;
    const fn = body("normal");
    const type = { name: "int", kind: GoKind.Int, size: 8 };
    fn.goSignature = {
      name: fn.name,
      parameters: [{ name: "source", type }],
      results: [],
    };
    recoverGoValues(fn, host, functionArchitecture(fn, host));
    assert(
      "Go register recovery requires declared arguments and uses one lookup",
      queries === 1 && fn.goSignature.parameters[0].name ===
          (available ? "source_" : "source"),
    );
  }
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
      // icj only changes with the loaded binary, which the obj stamp names
      if (command === "obj;e io.va;e bin.demangle;izc") {
        return method ? "widget" : "free";
      }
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
    assert(
      "a lifted dynamic call has its own empty input list and ordered results",
      call.callStorage?.argumentRegisters.length === 0 &&
        call.callStorage.returnRegisters?.[0] === "x2" &&
        call.callStorage.returnRegisters?.[1] === "x3",
    );
  }
}

{
  let ret = "x0", registerQueries = 0, available = true;
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command.startsWith("afij @")) {
          return JSON.stringify([{
            addr: Number(command.split(" @ ")[1]),
            name: "sample",
            size: 4,
            calltype: "arm64",
            attrs: "E",
          }]);
        }
        if (command.startsWith("afcrj @")) {
          registerQueries++;
          return available ? JSON.stringify({ ret, args: ["x0"] }) : "{}";
        }
        if (command === "ij") return '{"bin":{"lang":"swift"}}';
        if (command === "icj") {
          return JSON.stringify([{
            classname: "Widget",
            lang: "swift",
            methods: [{ name: "read()", addr: 0x1000 }],
          }]);
        }
        if (command === "k anal/cc/cc.swift.self") return "x20";
        if (command === "k anal/cc/cc.swift.error") return "x21";
        return "[]";
      },
    }),
  );
  assert(
    "a named Swift method keeps its receiver overlay",
    client.getCallConventionRegs(0x1000)?.self === "x20",
  );
  assert(
    "sharing named conventions does not leak a method receiver to free functions",
    Array.from({ length: 99 }, (_, i) => 0x1004 + i * 4).every((address) =>
      client.getCallConventionRegs(address)?.self === undefined
    ),
  );
  assert(
    "100 named callees share one register metadata query",
    registerQueries === 1,
  );
  ret = "x2";
  client.invalidateMetadata();
  assert(
    "convention edits invalidate the shared positive result",
    client.getCallConventionRegs(0x1004)?.ret === "x2" && registerQueries === 2,
  );
  available = false;
  client.invalidateMetadata();
  assert(
    "missing named conventions share one negative result",
    Array.from({ length: 100 }, (_, i) => 0x1000 + i * 4).every((address) =>
      client.getCallConventionRegs(address) === null
    ) && registerQueries === 3,
  );
}

{
  let queries = 0;
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        const addr = Number(command.match(/@ (0x[\da-f]+)$/)?.[1]);
        if (command.startsWith("afij")) {
          return JSON.stringify([{
            addr,
            name: "dynamic",
            size: 4,
            calltype: "dyncc:x0:x1",
          }]);
        }
        if (command.startsWith("afchj")) {
          queries++;
          return JSON.stringify({
            args: ["x0"],
            ret: "x1",
            arg_homes: [[`home_${addr}`]],
          });
        }
        return "[]";
      },
    }),
  );
  const first = client.getCallConventionRegs(0x1000);
  const second = client.getCallConventionRegs(0x2000);
  assert(
    "identical dynamic convention names retain function-specific homes",
    queries === 2 && first?.argHomes?.[0][0] === "home_4096" &&
      second?.argHomes?.[0][0] === "home_8192",
  );
}
