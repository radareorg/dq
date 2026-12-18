import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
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
  probe = false,
  sig = {} as AnalyzedSignature,
} = {}) {
  const fn = {
    addr: 0x1000,
    size: probe ? 16 : 4,
    callconv,
    name: "sym.func.1000",
  };
  const ops = [{
    addr: fn.addr + fn.size - 4,
    size: 4,
    type: "ret",
    opcode: "ret",
    esil: "x30,pc,=",
  }];
  // Two distinct calls reuse x21. A subsequent unrelated write prevents
  // recovering either path but must keep both sites in the diagnostic.
  const calls = probe
    ? [
      {
        addr: fn.addr,
        size: 4,
        type: "call",
        opcode: "bl 0x2000",
        jump: 0x2000,
      },
      {
        addr: fn.addr + 4,
        size: 4,
        type: "call",
        opcode: "bl 0x3000",
        jump: 0x3000,
      },
      {
        addr: fn.addr + 8,
        size: 4,
        type: "mov",
        opcode: "mov x21, 7",
        esil: "7,x21,=",
      },
    ]
    : [];
  const host = {
    isDartSnapshot: () => false,
    getRegisterProfile: () => profile,
    getFunctions: () => [fn],
    getFunctionCFG: () => ({
      blocks: [{ addr: fn.addr, ops: [...calls, ...ops], succs: [] }],
    }),
    getCallConventionRegs: () => ({
      args: ["x0"],
      self: "x20",
      ret: "x0",
      error,
    }),
    getFunctionSignature: () => sig,
    getMangledName: (addr: number) =>
      addr === 0x2000 ? typed : addr === 0x3000 ? checked : symbol,
    getMangledNames: (addr: number) =>
      addr === 0x2000 ? [typed] : addr === 0x3000 ? [checked] : aliases,
    getFunctionVars:
      () => [{ kind: "reg", name, ref: "x21", type: "int64_t", isarg: true }],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const ir = new IRBuilder(host as any, "swift").buildIRForFunctionAt(fn.addr)!;
  if (probe) {
    const [first, second, other] = ir.entryBlock.instructions;
    if (
      first.swiftErrorResult?.type !== "Cases.Failure" ||
      second.swiftErrorResult?.storage !== "x21" ||
      second.swiftErrorResult.type ||
      other.swiftErrorResult
    ) throw Error("error result did not follow its call");
    const result = decompileFunction(ir, host as any, "swift");
    return result.diagnostics.join("\n");
  }
  const ast = new Structurer(host as any).structure(ir);
  return new SwiftCodeGenerator().generateFunction(ast);
}
const diagnostic = render(plain, { probe: true });
if (!diagnostic.includes("unresolved Swift error path (0x1000, 0x1004)")) {
  throw Error(diagnostic);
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
