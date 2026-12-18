import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import type { AnalyzedSignature } from "../src/r2/RadareInterface.ts";

GlobalConfig.set("lang", "swift");
const profile = {
  alias_info: [["A0", "x0"], ["R0", "x0"], ["PC", "pc"], ["SP", "sp"], [
    "LR",
    "x30",
  ]]
    .map(([role_str, reg]) => ({ role_str, reg })),
  reg_info: ["x0", "x20", "x21", "x30", "pc", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: 64 * i,
    type_str: "gpr",
  })),
};
const checked = "_$s5Cases7checkedyS2iKF";
const typed = "_$s5Cases5typedyS2iAA7FailureOYKF";
const plain = "_$s5Cases5otheryS2iF";
function render(symbol: string, {
  callconv = "swift",
  aliases = [symbol],
  error = "x21",
  name = "error",
  sig = {} as AnalyzedSignature,
} = {}) {
  const fn = { addr: 0x1000, size: 4, callconv, name: "sym.func.1000" };
  const ops = [{
    addr: fn.addr,
    size: 4,
    type: "ret",
    opcode: "ret",
    esil: "x30,pc,=",
  }];
  const host = {
    getRegisterProfile: () => profile,
    getFunctions: () => [fn],
    getFunctionCFG: () => ({ blocks: [{ addr: fn.addr, ops, succs: [] }] }),
    getCallConventionRegs: () => ({
      args: ["x0"],
      self: "x20",
      ret: "x0",
      error,
    }),
    getFunctionSignature: () => sig,
    getMangledName: () => symbol,
    getMangledNames: () => aliases,
    getFunctionVars:
      () => [{ kind: "reg", name, ref: "x21", type: "int64_t", isarg: true }],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const ir = new IRBuilder(host as any, "swift").buildIRForFunctionAt(fn.addr)!;
  const ast = new Structurer(host as any).structure(ir);
  return new SwiftCodeGenerator().generateFunction(ast);
}
if (
  swiftSymbolInfo(typed)?.throwsType !== "Cases.Failure" ||
  swiftSymbolInfo(checked)?.throwsType !== undefined
) throw Error("error type");
for (
  const [symbol, suffix] of [
    [typed, " throws(Failure)"],
    [checked, " throws"],
    [plain, ""],
  ]
) {
  const code = render(symbol);
  if (!code.includes("(_ arg1: Int)" + suffix + " -> Int {")) throw Error(code);
}
for (
  const options of [
    { callconv: "arm64" },
    { error: "x20" },
    { aliases: [checked, plain] },
    { sig: { args: [{ name: "error", cc: "x21", type: "int64_t" }] } },
    {
      sig: {
        reflowExactSignature: true,
        args: [{ name: "error", cc: "x21", type: "int64_t" }],
      },
    },
  ]
) {
  const out = render(checked, options);
  if (out.includes(" throws") || !out.includes("_ error:")) throw Error(out);
}
if (!render(plain, { name: "saved" }).includes("_ saved:")) {
  throw Error("unrelated x21");
}
