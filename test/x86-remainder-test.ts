import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
} from "../src/ir/IR.ts";
import { recoverX86Remainders } from "../src/semantics/X86Remainder.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["rax", "eax", "rdx", "edx", "rdi", "edi"].map((name, i) => ({
    name,
    size: i % 2 ? 32 : 64,
    offset: Math.floor(i / 2) * 64,
  })),
});
function sequence(magic = 0x55555556, shift = 31) {
  const x = new IRRegister("edi", 32),
    q = new IRRegister("rax", 64),
    lo = new IRRegister("eax", 32),
    sign = new IRRegister("edx", 32);
  const c = (n: number) => new IRConstant(n, 64);
  const ops: [string, IROperand, IROperand, ...IROperand[]][] = [
    ["movsxd", q, x],
    ["imul", q, q, c(magic)],
    ["shr", q, c(32)],
    ["mov", sign, x],
    ["sar", sign, c(shift)],
    ["sub", lo, sign],
    ["lea", lo, new IRMemoryRef(q, 0, q, 2)],
    ["sub", x, lo],
    ["movsxd", q, x],
    ["shl", q, c(2)],
    ["lea", new IRRegister("rdx", 64), new IRMemoryRef(q)],
  ];
  return ops.map(([name, ...operands], i) => {
    const inst = new IRInstruction(
      i,
      i + 1,
      IROpcode.Assign,
      operands,
      undefined,
      undefined,
      name,
    );
    inst.operandSource = "opex";
    return inst;
  });
}
const insts = sequence();
recoverX86Remainders(insts, arch);
if (
  insts.length !== 4 || insts[0].expr?.toString() !== "edi = (edi ~% 3)" ||
  insts[0].endAddr !== 8
) throw Error("missing signed remainder");
const readTemp = sequence(), noCorrection = sequence(), liveFlags = sequence();
readTemp[8].operands[1] = new IRRegister("edx", 32);
noCorrection[5].operands[1] = new IRRegister("edi", 32);
liveFlags[9].mnemonic = "mov";
for (
  const test of [
    sequence(0x55555555),
    sequence(undefined, 30),
    readTemp,
    noCorrection,
    liveFlags,
    sequence().slice(0, -1),
  ]
) {
  recoverX86Remainders(test, arch);
  if (test[0].opcode === IROpcode.Mod) {
    throw Error("changed a non-equivalent sequence");
  }
}
