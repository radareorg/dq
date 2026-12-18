import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { block, op, ret } from "./fixtures/swift-cfg.ts";
import type { InstructionInfo } from "../src/r2/RadareInterface.ts";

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
function render(symbol: string, aliases = [symbol], body?: InstructionInfo[]) {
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
      blocks: body ? [block(body)] : [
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
  const { ast, diagnostics } = decompileFunction(ir, host as any, "swift");
  return {
    ir,
    diagnostics,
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

const leaf = "_$s5Cases3hopyS2iYaF";
function transfer(offset = 8, reg = "x1") {
  return [
    {
      ...op(
        0x1000,
        "load",
        "ldr x1, [x22, " + offset + "]",
        offset + ",x22,+,[8],x1,=",
      ),
      bytes: offset === 8 ? "c10640f9" : "c10240f9",
      opex: {
        operands: [{ type: "reg", value: "x1" }, {
          type: "mem",
          base: "x22",
          disp: offset,
        }],
      },
    },
    { ...op(0x1004, "add", "add x0, x0, 3", "3,x0,+,x0,="), bytes: "000c0091" },
    op(0x1008, "rjmp", "br " + reg, reg + ",pc,:="),
  ];
}
const returned = render(leaf, [leaf], transfer());
if (
  returned.diagnostics.length ||
  !returned.code.includes("return (arg1 &+ 3)") ||
  returned.code.includes("await")
) throw Error(returned.code + returned.diagnostics);
const clobber = transfer();
clobber[1] = op(0x1004, "mov", "mov x1, x0", "x0,x1,=");
for (
  const rejected of [
    render(leaf, [leaf], transfer(0)),
    render(leaf, [leaf], transfer(8, "x8")),
    render(leaf, [leaf], clobber),
    render(entry, [entry], transfer()),
    render(leaf, [leaf], [{
      ...op(0x1000, "jmp", "b 0x3000", "0x3000,pc,:="),
      jump: 0x3000,
    }]),
  ]
) {
  if (
    !rejected.diagnostics.some((d) =>
      d.includes("unresolved Swift async continuation")
    ) ||
    rejected.code.includes("await ")
  ) throw Error(rejected.code + rejected.diagnostics);
}
