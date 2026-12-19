import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";
import type { AnalyzedSignature } from "../src/r2/RadareInterface.ts";

Logger.setLevel("error");
GlobalConfig.set("lang", "swift");
const profile = {
  alias_info: [["A0", "x0"], ["A1", "x1"], ["R0", "x0"], ["PC", "pc"], [
    "SP",
    "sp",
  ], ["LR", "x30"]].map(([role_str, reg]) => ({ role_str, reg })),
  reg_info: ["x0", "x1", "x2", "x20", "x30", "pc", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
};
const equality = {
  owner: "A.S",
  member: "==",
  requirement: swiftSymbolInfo("$sSQ2eeoiySbx_xtFZTq")!,
};
const branch = {
  addr: 0x1000,
  size: 4,
  type: "jmp",
  opcode: "b 0x2000",
  jump: 0x2000,
  esil: "0x2000,pc,=",
};
const target = { name: "sym.func.2000", address: 0x2000, chain: [0x1000] };
function build({
  lang = "swift",
  callconv = "swift",
  attrs = "T",
  args = ["x0", "x1"],
  ops = [branch],
  witnesses = [equality],
  aliases = [] as string[],
  targetAliases = [] as string[],
  access = undefined as { I: string[]; W: string[] } | undefined,
  forward = target,
  sig = { ret: null, args: [] } as AnalyzedSignature,
  variadic = false,
} = {}) {
  const fn = {
    addr: 0x1000,
    size: ops.length * 4,
    callconv,
    attributes: functionAttributes(attrs),
    name: "sym.func.1000",
  };
  const host = {
    getRegisterProfile: () => profile,
    getFunctions: () => [fn],
    getFunctionCFG: () => ({ blocks: [{ addr: fn.addr, ops, succs: [] }] }),
    getCallConventionRegs: () => ({ args, ret: "x0" }),
    getFunctionSummary: (at: number) =>
      at === fn.addr
        ? {
          ...fn,
          address: at,
          doesNotReturn: false,
          variadic,
          forwardTarget: forward,
        }
        : undefined,
    getFunctionSignature: () => sig,
    getMangledNames: (at: number) => at === fn.addr ? aliases : targetAliases,
    getEsilFunctionAccess: (at: number) =>
      at === forward.address ? access : undefined,
    getSwiftWitnesses: () => witnesses,
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const ir = new IRBuilder(host as any, lang).buildIRForFunctionAt(fn.addr)!;
  const last = ir.entryBlock.instructions.at(-1)!;
  return { ir, last, host };
}
const { ir, last, host } = build();
if (
  !last.forwardsEntryArguments || !last.tailCall ||
  last.callTargetAddr !== 0x2000 ||
  ir.args.map((a) => a.ref).join() !== "x0,x1" || ir.returnType?.name !== "bool"
) throw Error("missing Equatable tail call");
const code = new SwiftCodeGenerator().generateFunction(
  new Structurer(host as any).structure(ir),
);
if (
  !code.includes("return func_2000(lhs, rhs)") || !code.includes("-> Bool") ||
  !code.includes("thunk -> func_2000") || target.name !== "sym.func.2000"
) {
  throw Error(code);
}
if (
  !build({ witnesses: [equality, { ...equality, owner: "A.T" }] }).last
    .forwardsEntryArguments
) throw Error("compatible aliases");
const chain = build({
  forward: { ...target, address: 0x3000, chain: [0x1000, 0x2000] },
});
if (
  chain.last.callTargetAddr !== 0x3000 || !chain.last.forwardsEntryArguments
) throw Error("verified chain");
const guessed = ["x0", "x1", "x2"].map((cc, i) => ({
  name: "arg" + (i + 1),
  cc,
  type: "int64_t",
}));
const analyzed = { args: ["x0", "x1", "x2"], sig: { args: guessed, argc: 3 } };
const withScratch = build({
  ...analyzed,
  access: { I: ["x0", "x1"], W: ["x2"] },
});
if (
  withScratch.ir.args.length !== 2 || !withScratch.last.forwardsEntryArguments
) throw Error("scratch register leaked");
const named = build({
  sig: { args: guessed.slice(0, 2) },
  forward: { ...target, name: "sym.sanitized_name" },
  targetAliases: ["_$s1A1aSiyF"],
});
if (named.last.callTarget !== "A.a" || !named.last.forwardsEntryArguments) {
  throw Error("target symbol lost");
}
const explicit = build({
  sig: { ret: "void", reflowExactSignature: true, args: [] },
});
if (
  !explicit.last.forwardsEntryArguments || explicit.ir.args.length ||
  explicit.ir.returnType?.name !== "void"
) throw Error("replaced exact signature");
for (
  const [reason, overrides] of Object.entries({
    missing: { witnesses: [] },
    mixed: { witnesses: [equality, { ...equality, member: "hash" }] },
    aliases: { aliases: ["_$s1A1aSiyF"] },
    lang: { lang: "c" },
    cc: { callconv: "arm64" },
    args: { args: ["x1", "x0"] },
    interrupt: { attrs: "TQ" },
    variadic: { variadic: true },
    return: { sig: { ret: "void" } },
    param: { sig: { args: [{ name: "value", type: "int" }] } },
    renamed: { sig: { args: [{ ...guessed[0], name: "left" }] } },
    typed: { sig: { args: [{ ...guessed[0], type: "int *" }] } },
    extra: analyzed,
    live: { ...analyzed, access: { I: ["x0", "x1", "x2"], W: ["x2"] } },
    unwritten: { ...analyzed, access: { I: ["x0", "x1"], W: [] } },
    wrongTarget: { forward: { ...target, address: 0x3000 } },
    clobber: { ops: [{ ...branch, esil: "0,x0,=,0x2000,pc,=" }] },
    conflicting: { ops: [{ ...branch, esil: "0x3000,pc,=" }] },
    conditional: { ops: [{ ...branch, opcode: "b.ne 0x2000", type: "cjmp" }] },
    setup: {
      ops: [{ ...branch, type: "mov", opcode: "mov x0, x1", esil: "x1,x0,=" }, {
        ...branch,
        addr: 0x1004,
      }],
    },
  })
) {
  const candidate = build(overrides);
  if (
    candidate.last.forwardsEntryArguments ||
    candidate.ir.args.some((a) => a.name === "lhs")
  ) throw Error(reason);
}
