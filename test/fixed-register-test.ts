import { Decompiler } from "../src/engine/Decompiler.ts";
import { testClient } from "./harness/client.ts";
import { visitEntryReads } from "../src/analysis/EntryRegisters.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
function assert(name: string, condition: boolean) {
  if (!condition) throw Error(name);
  console.log(`PASS ${name}`);
}
const registers = ["gp", "r4", "gp2", "tp", "r5", "r8", "pc", "sp"];
const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }],
  reg_info: registers.map((name, index) => ({
    name,
    size: 32,
    offset: (name === "r4" ? 0 : name === "r5" ? 3 : index) * 32,
    type: 0,
    type_str: "gpr",
  })),
};
let config =
  "anal.gp = 0x1800000\nanal.gp2 = 0x20000\nanal.roregs = tp,gp,missing,bad;cmd\n";
const queries: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    cmd(command: string) {
      queries.push(command);
      if (command === "drpj") return JSON.stringify(profile);
      if (command === "e anal.") return config;
      if (command === "ar tp") return "0x12345678";
      if (command === "ar gp") return "0xdeadbeef";
      throw Error(`unexpected query ${command}`);
    },
  } as R2Pipe),
);
let fixed = client.getFixedRegisterValues();
assert(
  "anal.gp overrides stale emulator gp and resolves its V850 alias",
  fixed.get("gp") === 0x1800000n && fixed.get("r4") === 0x1800000n,
);
assert("anal.gp2 supplies the secondary base", fixed.get("gp2") === 0x20000n);
assert(
  "readonly register values resolve storage aliases",
  fixed.get("tp") === 0x12345678n && fixed.get("r5") === 0x12345678n,
);
assert(
  "only existing explicitly readonly registers are queried",
  queries.filter((q) => q.startsWith("ar ")).join(",") === "ar tp,ar gp",
);
const configured = client.getExternalFacts();
const evidenceHost = testClient({
  getRegisterProfile: () => profile,
  getExternalFacts: () => ({
    ...configured,
    entries: [...configured.entries, {
      register: "zero",
      source: "hint",
      value: 7n,
    }],
  }),
  getFlagAt: (addr) =>
    addr === 0x1800000 ? { addr, name: "sym.pool" } : undefined,
  getFunctionAt: () => ({ name: "entry", addr: 0x1000, size: 4, callconv: "" }),
  getFunctionCFG: () => ({
    blocks: [{
      addr: 0x1000,
      ops: [{
        addr: 0x1000,
        size: 4,
        type: "mov",
        opcode: "mov r4,r8",
        esil: "r4,r8,=",
      }],
      succs: [],
    }],
  }),
});
const result = new Decompiler(evidenceHost, "c").decompileAt(0x1000);
const evidence = result.ir;
assert(
  "assumption and symbol reach the function header",
  result.renderer.generateFunction(result.ast).split("\n").some((line) =>
    line.includes("{ /* assume gp=0x1800000 (anal.gp) -> sym.pool")
  ),
);
assert(
  "only used assumptions retain their source and exact symbol",
  evidence.factNotes.join() === "assume gp=0x1800000 (anal.gp) -> sym.pool",
);
assert(
  "a hardware contradiction is diagnosed",
  evidence.diagnostics.some((d) => d.includes("hardware zero")),
);
config = "anal.gp = 0\nanal.roregs = \n";
assert(
  "unset pointers do not invent zero facts",
  client.getFixedRegisterValues().size === 0,
);
config = "anal.gp = 0x1800000\nanal.gpseed = tp\n";
assert(
  "anal.gpseed selects a different base register and values remain live",
  client.getFixedRegisterValues().get("r5") === 0x1800000n,
);

function lift(esils: string[], values = fixed, registerProfile = profile) {
  const ops = esils.map((esil, i) => ({
    addr: 0x1000 + i * 4,
    size: 4,
    type: "mov",
    opcode: "mov gp, r8",
    esil,
  }));
  const host = testClient({
    getRegisterProfile: () => registerProfile,
    getFixedRegisterValues: () => values,
    getFunctionAt: () => ({
      name: "fixed",
      addr: 0x1000,
      size: ops.length * 4,
      callconv: "",
    }),
    getFunctionCFG: () => ({ blocks: [{ addr: 0x1000, ops, succs: [] }] }),
  });
  return [
    ...new IRBuilder(host).buildIRForFunctionAt(0x1000)!.basicBlocks.values(),
  ][0]
    .instructions.map((inst) => inst.expr as AssignExpression);
}
const table = lift(["16,-383,<<,gp,+,r8,=", "1768,r8,+,r8,="]);
assert(
  "V850 movhi/movea wraps the signed displacement to the table address",
  table[1].src instanceof ConstantExpression &&
    table[1].src.constant.value === 0x106e8,
);
const copy = lift(["r4,r8,="])[0];
assert(
  "fixed register copies become constants",
  copy.src instanceof ConstantExpression &&
    copy.src.constant.value === 0x1800000,
);
const store = lift(["r8,4,gp,+,=[4]"])[0];
assert(
  "fixed bases resolve store addresses without replacing stored values",
  store.dst instanceof MemoryExpression && !store.dst.memref.base &&
    store.dst.memref.offset === 0x1800004 &&
    store.src instanceof RegisterExpression,
);
const load = lift(["4,gp2,+,[4],r8,="])[0];
assert(
  "secondary bases resolve memory reads",
  load.src instanceof MemoryExpression && !load.src.memref.base &&
    load.src.memref.offset === 0x20004,
);
const write = lift(["tp,gp,="])[0];
assert(
  "assignment destinations remain registers",
  write.dst instanceof RegisterExpression && write.dst.register.name === "gp",
);
const unknown = lift(["r8,r5,+,r8,="], new Map())[0];
assert(
  "mutable registers remain symbolic",
  !(unknown.src instanceof ConstantExpression),
);

const wideProfile = {
  reg_info: [
    { name: "base", size: 64, offset: 0, type_str: "gpr" },
    { name: "lo", size: 32, offset: 0, type_str: "gpr" },
    { name: "hi", size: 8, offset: 8, type_str: "gpr" },
    { name: "unrelated", size: 64, offset: 0, type: 1 },
    { name: "flags", size: 8, offset: 0, type_str: "flg" },
    { name: "partial", size: 32, offset: 48, type_str: "gpr" },
  ],
};
const wide = new Radare2Client(
  new MetadataContext({
    cmd(command: string) {
      if (command === "drpj") return JSON.stringify(wideProfile);
      if (command === "e anal.") return "anal.roregs = base";
      if (command === "ar base") return "0xfedcba9876543210";
      throw Error(command);
    },
  } as R2Pipe),
).getFixedRegisterValues();
assert(
  "readonly 64-bit values remain exact and respect alias widths and banks",
  wide.get("base") === 0xfedcba9876543210n && wide.get("lo") === 0x76543210n &&
    wide.get("hi") === 0x32n && !wide.has("unrelated") && !wide.has("flags") &&
    !wide.has("partial"),
);

const mixed = lift(
  ["r8,gp,+,[4],r5,="],
  new Map([
    ["gp", 0x100000000n],
    ["r8", 0x20n],
  ]),
  {
    ...profile,
    reg_info: profile.reg_info.map((reg) =>
      (reg.name === "gp" || reg.name === "pc") ? { ...reg, size: 64 } : reg
    ),
  },
)[0];
assert(
  "fixed indices keep the address base width",
  mixed.src instanceof MemoryExpression &&
    mixed.src.memref.offset === 0x100000020,
);

const pic = lift(["16,r8,+,gp,=", "4,gp,+,[4],r8,="]);
assert(
  "a PIC prologue recomputes gp before the load",
  pic[1].src instanceof MemoryExpression &&
    pic[1].src.memref.base?.name === "gp",
);
const aliasWrite = lift(["r8,r4,=", "gp,r8,="]);
assert(
  "a write through a storage alias kills the entry value",
  aliasWrite[1].src instanceof RegisterExpression,
);

for (const loop of [false, true]) {
  const fn = new IRFunction("test", 0);
  for (const [a, b] of [[0, 1], [0, 2], [1, 3], [2, 3]]) fn.addEdge(a, b);
  if (loop) fn.addEdge(3, 0);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  for (const block of fn.basicBlocks.values()) {
    block.addInstruction(
      new IRInstruction(
        block.addr,
        block.addr + 1,
        IROpcode.Assign,
        [],
        new AssignExpression(reg(block.addr === 2 ? "r4" : "r8"), reg("gp")),
      ),
    );
  }
  const reads: number[] = [];
  visitEntryReads(
    fn,
    ArchModel.fromRegisterProfile(profile),
    ["gp"],
    (_, live, inst) => {
      if (live.has("gp")) reads.push(inst.addr);
    },
  );
  assert(
    loop
      ? "backedge blocks entry substitution"
      : "one write blocks substitution at a join",
    reads.sort().join(",") === (loop ? "" : "0,1,2"),
  );
}

{
  const fn = new IRFunction("compare", 0);
  const block = fn.createBlock(0);
  for (
    const [i, opcode] of [IROpcode.Cmp, IROpcode.Assign, IROpcode.Ret].entries()
  ) {
    block.addInstruction(
      new IRInstruction(i, i + 1, opcode, [new IRRegister("r4", 32)]),
    );
  }
  const live = visitEntryReads(fn, ArchModel.fromRegisterProfile(profile), [
    "gp",
  ]);
  assert(
    "operand comparisons read an alias, assignments kill it",
    !!live.get(1)?.has("gp") && !live.get(2)?.has("gp"),
  );
}
