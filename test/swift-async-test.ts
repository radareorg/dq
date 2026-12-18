import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { block, op, ret } from "./fixtures/swift-cfg.ts";

GlobalConfig.set("lang", "swift");
const profile = {
  alias_info: [["A0", "x0"], ["R0", "x0"], ["PC", "pc"], ["SP", "sp"], [
    "LR",
    "x30",
  ]]
    .map(([role_str, reg]) => ({ role_str, reg })),
  reg_info: ["x0", "x1", "x8", "x20", "x21", "x22", "x30", "pc", "sp"]
    .map((name, i) => ({ name, size: 64, offset: 64 * i, type_str: "gpr" })),
};
const entry = "_$s5Cases5maybeyS2iYaKF";
const cc = { args: ["x0", "x1"], ret: "x0", self: "x20", error: "x21" };
function render(symbol: string, aliases = [symbol]) {
  const fn = {
    addr: 0x1000,
    size: 12,
    name: "sym.func.1000",
    callconv: "swift",
  };
  const host = {
    isDartSnapshot: () => false,
    getRegisterProfile: () => profile,
    getFunctions: () => [fn],
    getFunctionSignature: () => ({}),
    getCallConventionRegs: () => cc,
    getMangledName: () => symbol,
    getMangledNames: () => aliases,
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getFunctionCFG: () => ({
      blocks: [
        block(
          [{
            ...op(0x1000, "cjmp", "cbz x20, 0x1008", "x20,!,?{,0x1008,pc,:=,}"),
            jump: 0x1008,
            fail: 0x1004,
          }],
          0x1008,
          0x1004,
        ),
        block([ret(0x1004)]),
        block([ret(0x1008)]),
      ],
    }),
  };
  const ir = new IRBuilder(host as any, "swift").buildIRForFunctionAt(fn.addr)!;
  const { ast } = decompileFunction(ir, host as any, "swift");
  return {
    ir,
    code: new SwiftCodeGenerator(true, true, () => symbol).generateFunction(
      ast,
    ),
  };
}
for (const [suffix, role] of [["TQ0_", "await"], ["TY1_", "suspend"]]) {
  const { ir, code } = render(entry + suffix);
  if (
    ir.swiftResume !== role || ir.isAsync || ir.receiver ||
    ir.callingConvention?.self || ir.callingConvention?.error ||
    !code.includes("Cases_maybe_resume") || !code.includes("x20") ||
    code.includes("self") || code.includes("async throws") ||
    code.includes("arg1: Int)")
  ) throw Error(code);
}
const original = render(entry);
if (
  cc.self !== "x20" || cc.error !== "x21" || original.ir.swiftResume ||
  !original.code.includes("func maybe(_ arg1: Int) async throws -> Int")
) throw Error(original.code);
for (
  const value of [render(entry + "Tu"), render(entry, [entry, entry + "TQ0_"])]
) {
  if (value.ir.swiftResume || value.ir.isAsync || value.ir.swiftThrows) {
    throw Error(value.code);
  }
}
