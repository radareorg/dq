// arm64 capture, reduced to CFG, opcodes and ESIL. See doc/value-trial.md.
import { IRBuilder } from "../../src/analysis/IRBuilder.ts";
import { ArchModel } from "../../src/arch/ArchUtils.ts";
import { testClient } from "../harness/client.ts";
const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "SP", reg: "sp" }, {
    role_str: "A0",
    reg: "x0",
  }, { role_str: "A1", reg: "x1" }],
  reg_info: ["x0", "x1", "x2", "x3", "sp", "fp", "lr", "pc", "w0", "w1"].map((
    name,
    i,
  ) => ({
    name,
    size: i < 8 ? 64 : 32,
    offset: (i % 8) * 64,
    type: 0,
    type_str: "gpr",
  })),
};
export const arch = ArchModel.fromRegisterProfile(profile).forTarget("arm");
function block(offset: number, succs: number[], rows: string[][]) {
  return {
    addr: base + offset,
    succs: succs.map((n) => base + n),
    jump: succs.length ? base + succs[0] : undefined,
    fail: succs.length === 2 ? base + succs[1] : undefined,
    ops: rows.map(([type, opcode, esil], i) => ({
      addr: base + offset + i * 4,
      size: 4,
      type,
      opcode,
      esil,
    })),
  };
}
const base = 0x100000334;
const blocks = [
  block(0, [20, 8], [[
    "cmp",
    "cmp w0, 2",
    "0x2,w0,==,$z,zf,:=,31,$s,nf,:=,32,$b,!,cf,:=,31,0x2,w0,^,0x2,w0,-,w0,^,&,>>,1,&,vf,:=",
  ], ["cjmp", "b.lt 0x100000348", "nf,vf,^,?{,4294968136,pc,:=,}"]]),
  block(8, [28], [["mov", "mov w0, 0xb", "0xb,w0,=,w0,x0,="], [
    "mov",
    "mov w1, 1",
    "0x1,w1,=,w1,x1,=",
  ], ["jmp", "b 0x100000350", "4294968144,pc,:="]]),
  block(20, [28], [["mov", "mov w0, 0x16", "0x16,w0,=,w0,x0,="], [
    "mov",
    "mov w1, 2",
    "0x2,w1,=,w1,x1,=",
  ]]),
  block(28, [], [
    [
      "store",
      "stp x29, x30, [sp, -0x10]!",
      "16,sp,-=,fp,sp,=[8],lr,sp,8,+,=[8]",
    ],
    ["mov", "mov x29, sp", "sp,fp,="],
    ["call", "bl 0x100000328", "pc,lr,:=,4294968104,pc,:="],
    [
      "load",
      "ldp x29, x30, [sp], 0x10",
      "sp,[8],fp,=,sp,8,+,[8],lr,=,16,sp,+=",
    ],
    ["ret", "ret", "lr,pc,:="],
  ]),
];
export function liftPair() {
  const host = testClient({
    getRegisterProfile: () => profile,
    getArchitecture: () => "arm",
    getFunctionAt: () => ({ name: "main", addr: base, size: 48, callconv: "" }),
    getFunctionCFG: () => ({ blocks }),
  });
  return new IRBuilder(host).buildIRForFunctionAt(base)!;
}
