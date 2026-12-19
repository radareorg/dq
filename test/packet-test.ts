import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { registerInputs } from "../src/analysis/RegisterInputs.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { instructionExprs, UnknownEffectExpression } from "../src/ir/IR.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { NativeAnalysis } from "../src/r2/NativeAnalysis.ts";
import type { InstructionInfo, PacketSlot } from "../src/r2/RadareInterface.ts";

function check(ok: boolean, what: string) {
  if (!ok) throw Error(what);
  console.log("PASS " + what);
}
const slots: PacketSlot[] = [0, 1].map((i) => ({
  mnemonic: "copyd",
  type: "mov",
  bits: [[32 * i, 32]],
  operands: [
    { type: "reg", value: "r" + i, rw: 2 },
    { type: "reg", value: "r" + (1 - i), rw: 1 },
  ],
}));
const packet = { version: 1, modeled: true, slots };
const swap: InstructionInfo = {
  addr: 4096,
  size: 8,
  bytes: "010000ea0000046a",
  type: "unk",
  opcode: "copyd $r0 = $r1 || copyd $r1 = $r0 ;;",
  esil: "r1,NUM,r0,NUM,r1,=,r0,=",
};
const graph = (op: InstructionInfo) => ({
  blocks: [{ addr: 4096, size: 8, ops: [op], succs: [] }],
});
let row = { ...swap, opex: { packet } };
const pipe: any = {
  cmd: (command: string) => {
    if (command.startsWith("agfj")) return JSON.stringify([graph(swap)]);
    if (command.startsWith("aoj")) return JSON.stringify([row]);
    return "[]";
  },
};
(globalThis as any).r2 = pipe;
const fromClient = () =>
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0];
check(fromClient().opex?.packet?.slots.length === 2, "aoj supplies both slots");
row.bytes = "0000000000000000";
check(!fromClient().opex?.packet, "stale bytes rejected");
row = { ...swap, opex: { packet }, size: 4 };
check(!fromClient().opex?.packet, "wrong size rejected");
row = { ...swap, opex: { packet }, addr: 4100 };
check(!fromClient().opex?.packet, "interior address rejected");
(globalThis as any).__r2dqFunctions = () => [];
(globalThis as any).__r2dqOperands =
  () => [[4096, 8, swap.bytes, "copyd", "unk", 0, 0, "", 0, 0, { packet }]];
pipe.analysis = new NativeAnalysis(pipe.cmd);
check(
  fromClient().opex?.packet?.slots.length === 2,
  "native operand row carries packet",
);
const profile = {
  alias_info: ["pc", "r0", "r0", "r1", "sp"].map((reg, i) => ({
    reg,
    role_str: ["PC", "R0", "A0", "A1", "SP"][i],
  })),
  reg_info: ["pc", "r0", "r1", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
};
const arch = ArchModel.fromRegisterProfile(profile);
function lift(op: InstructionInfo) {
  const client: any = {
    getRegisterProfile: () => profile,
    getFunctions:
      () => [{ addr: 4096, name: "swap", size: 8, callconv: "native" }],
    getFunctionSignature: () => ({ ret: "int", args: [] }),
    getFunctionCFG: () => graph(op),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getCallConventionRegs: () => ({ args: ["r0", "r1"], ret: "r0" }),
  };
  return new IRBuilder(client).buildIRForFunctionAt(4096)!.basicBlocks.get(
    4096,
  )!.instructions;
}
const op = { ...swap, opex: { packet } };
const insts = lift(op);
check(
  insts.length === 1 && instructionExprs(insts[0]).length >= 3,
  "swap lifts once with saved input",
);
for (const modeled of [true, false]) {
  const input = { ...swap, opex: { packet: { ...packet, modeled } } };
  const inputs = registerInputs(graph(input), 4096, arch);
  check(
    inputs.has("r0") && inputs.has("r1"),
    "both old inputs with modeled=" + modeled,
  );
}
for (
  const bad of [{ ...packet, modeled: false }, { ...packet, version: 2 }, {
    ...packet,
    slots: [],
  }, {
    ...packet,
    slots: [{ ...slots[0], bits: [[48, 32] as [number, number]] }],
  }]
) {
  const [inst] = lift({ ...swap, opex: { packet: bad } });
  check(
    inst.expr instanceof UnknownEffectExpression && !inst.exprs,
    "incomplete packet cannot lift partial ESIL",
  );
}
const cfg = new CFGNormalizer({
  getOpsAt: () => {
    throw Error("decoded interior");
  },
}).normalize(graph({ ...op, type: "jmp", jump: 4100 }));
check(cfg.blocks.length === 1, "no synthetic block inside a packet");
const branch = lift({
  ...op,
  type: "cjmp",
  jump: 4108,
  fail: 4104,
  opcode: "cb.dnez $r0? 0x100c || copyd $r0 = $r1 ;;",
  bytes: "c00000880100006a",
  esil: "r0,!,!,r1,NUM,r0,=,?{,0x100c,pc,=,}",
  opex: {
    packet: {
      ...packet,
      slots: [{
        ...slots[0],
        type: "cjmp",
        mnemonic: "cb.dnez",
        jump: 4108,
        fail: 4104,
      }, slots[1]],
    },
  },
});
check(
  branch.length === 2 && branch[0].addr === branch[0].endAddr &&
    branch[1].isJump(),
  "parallel writes precede the transfer at one address",
);
