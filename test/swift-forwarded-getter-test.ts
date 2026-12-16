import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftWitnessGetter } from "../src/semantics/SwiftWitnessGetter.ts";

const wrapper = [
  "stp x20, x19, [sp, -0x20]!",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "mov x19, x8",
  "bl 0x2000",
  "stp x0, x1, [x19]",
  "ldp x29, x30, [sp, 0x10]",
  "ldp x20, x19, [sp], 0x20",
  "ret",
];
const body = [
  "sub sp, sp, 0x40",
  "stp x20, x19, [sp, 0x20]",
  "stp x29, x30, [sp, 0x30]",
  "add x29, sp, 0x30",
  "mov x0, 0",
  "bl 0x3000",
  "mov x1, x0",
  "mov x0, x20",
];
const getter = "_$s1A1SO2idSSvg";
function recover({
  code = wrapper,
  target = body,
  aliases = [] as string[],
  vars = [] as string[],
  arg = "arg1",
  bits = 64,
  sig = {},
  self = "x20",
} = {}) {
  const ir = new IRFunction("sym.func.1000", 0x1000);
  ir.createBlock(ir.addr);
  ir.callingConvention = {
    name: "swift",
    args: ["x0", "x1"],
    self: "x20",
    ret: "x0",
  };
  ir.args = [arg, "arg2"].map((name, i) => ({
    name,
    type: TypeInfo.integer(bits),
    ref: "x" + i,
  }));
  const fn = new FunctionNode([0x1000, 0x1024], ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    parameters: [],
    returnType: { name: "int" },
  }, new BlockNode([0x1000, 0x1024]));
  fn.swiftWitnesses = ["A.S"];
  const host = {
    getOpsAt: (at: number, n: number) =>
      (at === ir.addr ? code : target).slice(0, n).map((opcode, i) => ({
        addr: at + i * 4,
        size: 4,
        opcode,
        mnemonic: opcode.split(" ")[0],
        type: opcode.startsWith("bl ") ? "call" : "other",
        jump: opcode.startsWith("bl ") ? Number(opcode.slice(3)) : undefined,
      })),
    getFunctionVars: () => vars.map((ref) => ({ ref })),
    getMangledNames: (at: number) => at === 0x2000 ? aliases : [],
    getFunctionSignature: (at: number) => at === 0x2000 ? sig : {},
    getCallConventionRegs: () => ({ self, ret: "x0" }),
    getSwiftWitnesses: () => [{
      owner: "A.S",
      member: "id.getter",
      associatedResult: "String",
      requirement: swiftSymbolInfo("$ss12IdentifiableP2id2IDQzvgTq"),
    }],
  } as unknown as Radare2Interface;
  return recoverSwiftWitnessGetter(fn, ir, host)
    ? new SwiftCodeGenerator().generateFunction(fn)
    : "";
}
const stripped = recover();
if (
  !stripped.includes("func func_1000(_ value: A.S) -> String") ||
  stripped.match(/func_2000\(value\)/g)?.length !== 1
) throw Error("wrong forwarded call " + stripped);
const named = recover({ aliases: [getter] });
if (!named.includes("return value.id") || named.includes("var id:")) {
  throw Error("recursive getter " + named);
}
if (!recover({ target: body.with(4, "ldrb w8, [x20]") })) {
  throw Error("tag load");
}
for (
  const [reason, options] of Object.entries({
    differentOwner: { aliases: [getter, "_$s1A1TO2idSSvg"] },
    otherMember: { aliases: ["_$s1A1SO4nameSSvg"] },
    savedOnly: { target: body.with(7, "mov x0, x21") },
    overwrite: { target: body.with(4, "mov x20, x0") },
    swap: { code: wrapper.with(5, "stp x1, x0, [x19]") },
    recursive: { code: wrapper.with(4, "bl 0x1000") },
    wrongRole: { self: "x21" },
    typed: { bits: 32 },
    explicit: { vars: ["x0"] },
    parameter: { arg: "source" },
    signature: { sig: { reflowExactSignature: true } },
  })
) if (recover(options)) throw Error("accepted " + reason);
