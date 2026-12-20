import { Logger } from "../src/utils/Logger.ts";
import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { registerInputs } from "../src/analysis/RegisterInputs.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { functionArchitecture } from "../src/analysis/FunctionArchitecture.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import {
  instructionExprs,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { NativeAnalysis } from "../src/r2/NativeAnalysis.ts";
import type { InstructionInfo, PacketSlot } from "../src/r2/RadareInterface.ts";

Logger.setLevel("error");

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
  blocks: [{ addr: 4096, size: op.size ?? 8, ops: [op], succs: [] }],
});
let row: InstructionInfo = { ...swap, opex: { packet } };
const pipe = {
  fload: () => "",
  cmd: (command: string) => {
    if (command.startsWith("agfj")) return JSON.stringify([graph(swap)]);
    if (command.startsWith("aoj")) return JSON.stringify([row]);
    return "[]";
  },
};
const fromClient = (analysis?: NativeAnalysis) =>
  new Radare2Client(new MetadataContext({ ...pipe, analysis })).getFunctionCFG(
    4096,
  ).blocks[0].ops[0];
check(fromClient().opex?.packet?.slots.length === 2, "aoj supplies both slots");
row.bytes = "0000000000000000";
check(!fromClient().opex?.packet, "stale bytes rejected");
row = { ...swap, opex: { packet }, size: 4 };
check(!fromClient().opex?.packet, "wrong size rejected");
row = { ...swap, opex: { packet }, addr: 4100 };
check(!fromClient().opex?.packet, "interior address rejected");
row = { ...swap, opex: { packet }, bytes: undefined };
check(
  !fromClient().opex?.packet,
  "no packet enrichment without matching bytes",
);
row = { ...swap, opex: { packet }, size: undefined };
check(!fromClient().opex?.packet, "no packet enrichment without matching size");
Object.assign(globalThis, {
  __r2dqFunctions: () => [],
  __r2dqOperands:
    () => [[4096, 8, swap.bytes, "copyd", "unk", 0, 0, "", 0, 0, { packet }]],
});
check(
  fromClient(new NativeAnalysis(pipe.cmd)).opex?.packet?.slots.length === 2,
  "native operand row carries packet",
);
const profile = {
  alias_info: ["pc", "r0", "r0", "r1", "sp", "ra"].map((reg, i) => ({
    reg,
    role_str: ["PC", "R0", "A0", "A1", "SP", "LR"][i],
  })),
  reg_info: ["pc", "r0", "r1", "sp", "ra"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
};
const arch = ArchModel.fromRegisterProfile(profile);
function build(op: InstructionInfo, exact = false) {
  const client = Object.assign(new Radare2Client(new MetadataContext(pipe)), {
    getRegisterProfile: () => profile,
    getNameAt: (addr: number) => addr === 4108 ? "callee" : undefined,
    getFunctionAt: () => ({
      addr: 4096,
      name: "swap",
      size: op.size,
      callconv: "native",
    }),
    getFunctionSignature: () => ({
      ret: "int",
      args: [],
      reflowExactSignature: exact,
    }),
    getFunctionCFG: () => graph(op),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getCallConventionRegs: () => ({ args: ["r0", "r1"], ret: "r0" }),
  });
  return new IRBuilder(client).buildIRForFunctionAt(4096)!;
}
function lift(op: InstructionInfo) {
  return build(op).basicBlocks.get(4096)!.instructions;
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
// Synthetic contradictions exercise the fallback, not TI timing.
for (
  const timing of [
    { delay_cycles: 5 },
    { nop_cycles: 3 },
    {
      operands: [{
        ...slots[0].operands![0],
        cycles: [1, 2] as [number, number],
      }],
    },
    {
      operands: [{
        ...slots[0].operands![0],
        high_cycles: [2, 2] as [number, number],
      }],
    },
  ]
) {
  const timed = { ...packet, slots: [{ ...slots[0], ...timing }, slots[1]] };
  const [inst] = lift({ ...op, opex: { packet: timed } });
  check(
    inst.expr instanceof UnknownEffectExpression && !inst.exprs,
    "cycle-dependent packets cannot replay same-cycle ESIL",
  );
}
const cfg = new CFGNormalizer({
  getOpsAt: () => {
    throw Error("decoded interior");
  },
}).normalize(graph({ ...op, type: "jmp", jump: 4100 }));
check(cfg.blocks.length === 1, "no synthetic block inside a packet");
{
  // agfj can repeat a packet's last word in its block when another edge
  // points to a separate decode of that word.
  const tail = { addr: 4100, size: 4, type: "mov" };
  const next = { addr: 4104, size: 4, type: "ret" };
  const transfer = { ...op, type: "cjmp", jump: 4100, fail: 4104 };
  const input = {
    blocks: [
      { addr: 4096, size: 8, succs: [], ops: [transfer, tail] },
      { addr: 4100, size: 4, succs: [], ops: [tail], jump: 4104 },
      { addr: 4104, size: 4, succs: [], ops: [next] },
    ],
  };
  const [parent, entry] = new CFGNormalizer().normalize(input).blocks;
  check(
    parent.ops.length === 1 && parent.ops[0] === transfer &&
      parent.jump === 4100 && parent.fail === 4104,
    "a repeated slot cannot hide the packet terminator",
  );
  check(
    entry.ops[0] === tail && input.blocks[0].ops.length === 2,
    "the separate entry and source graph stay intact",
  );
  const opaque = { ...op, opex: { packet: { ...packet, modeled: false } } };
  const [linear] = new CFGNormalizer().normalize({
    blocks: [{ addr: 4096, size: 12, succs: [], ops: [opaque, tail, next] }],
  }).blocks;
  check(
    linear.ops.length === 2 && linear.ops[1] === next,
    "an opaque packet covers its tail and stops at the next instruction",
  );
}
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
        operands: [{ type: "reg", value: "r0", rw: 1 }],
        type: "cjmp",
        mnemonic: "cb.dnez",
        jump: 4108,
        fail: 4104,
      }, { ...slots[0], bits: slots[1].bits }],
    },
  },
});
check(
  branch.length === 2 && branch[0].addr === branch[0].endAddr &&
    branch[1].isJump(),
  "parallel writes precede the transfer at one address",
);

for (
  const broken of [
    { ...op, bytes: undefined },
    { ...op, esil: "" },
    { ...op, esil: "1,r0,=,0,GOTO" },
  ]
) {
  const [inst] = lift(broken);
  check(
    inst.expr instanceof UnknownEffectExpression && !inst.exprs,
    "missing evidence or unsupported ESIL keeps the entire packet opaque",
  );
  const reads = registerInputs(graph(broken), 4096, arch);
  check(
    reads.has("r0") && reads.has("r1"),
    "failed lift still reads incoming slot operands",
  );
}

const wide = {
  ...op,
  size: 40,
  bytes: op.bytes!.padEnd(80, "0"),
  opex: {
    packet: {
      ...packet,
      slots: [
        { ...slots[0], bits: [[0, 32], [288, 32]] as [number, number][] },
        slots[1],
      ],
    },
  },
};
check(
  instructionExprs(lift(wide)[0]).length >= 3,
  "packet size is independent of one decoder's maximum",
);
const wideGraph = graph({ ...wide, type: "jmp", jump: 4132 });

new CFGNormalizer({
  getOpsAt: () => {
    throw Error("decoded interior of wide packet");
  },
}).normalize(wideGraph);

const opaque = {
  ...op,
  mnemonic: "brk",
  opex: { packet: { ...packet, modeled: false } },
};
const next = { ...op, addr: 4104 };
const intact = new CFGNormalizer().normalize({
  blocks: [{ addr: 4096, size: 16, ops: [opaque, next], succs: [] }],
});
check(
  intact.blocks[0].ops.length === 2,
  "a slot mnemonic cannot truncate a block",
);

const returning = {
  ...op,
  type: "ret",
  bytes: "0000d08f0100006a",
  opcode: "ret || copyd $r0 = $r1 ;;",
  esil: "r1,NUM,r0,=,ra,pc,=",
  opex: {
    packet: {
      ...packet,
      slots: [{
        ...slots[0],
        type: "ret",
        mnemonic: "ret",
        operands: [{ type: "reg", value: "ra", rw: 1, implicit: true }],
      }, { ...slots[0], bits: slots[1].bits }],
    },
  },
};
const result = build(returning);
check(
  result.args.length === 2 && result.args[0].ref === "r0" &&
    result.args[1].ref === "r1" && result.args[1].type.size === 64,
  "return packet preserves an unused earlier ABI slot",
);
check(
  build(returning, true).args.length === 0,
  "an exact signature wins over packet inputs",
);
const call = {
  ...returning,
  type: "call",
  jump: 4108,
  bytes: "030000980100006a",
  opcode: "unrelated display text",
  esil: "r1,NUM,r0,=,0x1008,ra,=,0x100c,pc,=",
  opex: {
    packet: {
      ...packet,
      slots: [{
        ...returning.opex.packet.slots[0],
        operands: [{ type: "reg", value: "ra", rw: 2, implicit: true }],
        type: "call",
        mnemonic: "call",
      }, returning.opex.packet.slots[1]],
    },
  },
};
const caller = build(call);
const [setup, transfer] = caller.entryBlock.instructions;
check(
  transfer.isCall() && setup.addr === transfer.addr &&
    transfer.jump === call.jump,
  "call retains the parent target and setup at the same address",
);
const reads = registerInputs(graph(call), 4096, arch, () => ["r0"]);
check(
  reads.has("r1") && !reads.has("r0"),
  "the call consumes the new first argument",
);
for (const modeled of [true, false]) {
  const producer = {
    ...call,
    esil: "0x1008,ra,=,0x100c,pc,=",
    opex: {
      packet: { ...packet, modeled, slots: [call.opex.packet.slots[0]] },
    },
  };
  const cfg = graph(producer);
  cfg.blocks[0].ops.push({ ...returning, addr: 4104 });
  check(
    !registerInputs(cfg, 4096, arch).has("r1"),
    "parent call clobbers later input even without display evidence",
  );
}

for (const fn of [caller, result]) {
  const arch = functionArchitecture(fn);
  new ConstPropPass(arch).apply(fn);
  new DeadCodeElimPass(arch).apply(fn);
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const incoming = snapshots.get(4096)?.regs.get("r0");
  check(
    incoming instanceof RegisterExpression && incoming.register.name === "r1",
    "transfer snapshot at the packet address includes the parallel copy",
  );
  const source = new CCodeGenerator().generateFunction(
    new Structurer().structure(fn, snapshots, undefined, arch),
  );
  check(
    source.includes(fn === caller ? "callee(arg2);" : "return arg2;"),
    "rendered transfer uses the incoming second argument",
  );
}
