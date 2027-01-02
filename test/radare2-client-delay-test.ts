export {};
const queries: string[] = [];
let nativeDelay: unknown = 1;
let blockDelay: unknown = undefined;
let nativeSize = 4;
let nativeBytes = "01000000";
let opAddr = 4096;
let incompleteExactDecode = false;
let hintBase: number | undefined = 10;
(globalThis as any).r2 = {
  cmd(command: string) {
    queries.push(command);
    if (command.startsWith("agfj")) {
      return JSON.stringify([{
        blocks: [{
          addr: 4096,
          size: 4,
          ops: [{
            addr: opAddr,
            size: 4,
            bytes: "01000000",
            type: "cjmp",
            delay: blockDelay,
          }],
        }],
      }]);
    }
    if (command.startsWith("aoj")) {
      if (incompleteExactDecode && command.startsWith("aoj 1 ")) return "[]";
      return JSON.stringify([{
        addr: opAddr,
        size: nativeSize,
        bytes: nativeBytes,
        delay: nativeDelay,
        immbase: hintBase,
        nword: 0,
        opex: { operands: [{ type: "imm", value: 8192 }] },
      }]);
    }
    return "[]";
  },
};
const { Radare2Client } = await import("../src/r2/Radare2Client.ts");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
for (
  const [provided, expected] of [[1, 1], [0, 0], [-1, undefined], [
    "1",
    undefined,
  ], [1.5, undefined]]
) {
  nativeDelay = provided;
  const cfg = new Radare2Client().getFunctionCFG(4096);
  assert(
    `existing structured merge validates delay ${provided}`,
    cfg.blocks[0].ops[0].delay === expected,
  );
}
nativeDelay = 1;
blockDelay = 0;
assert(
  "agfj explicit no-delay overrides aoj delay without truthiness loss",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === 0,
);
assert(
  "immediate hint survives the existing structured merge",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].immbase === 10,
);
hintBase = undefined;
assert(
  "removing a hint leaves no cached presentation evidence",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].immbase ===
    undefined,
);
assert(
  "each contiguous function needs one exact-size structured query",
  queries.filter((q) => q.startsWith("aoj ")).join(",") ===
    Array(8).fill("aoj 1 @ 0x1000").join(","),
);

blockDelay = undefined;
nativeDelay = 1;
nativeSize = 8;
assert(
  "structured merge rejects a different instruction size",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === undefined,
);
nativeSize = 4;
nativeBytes = "81000000";
assert(
  "structured merge rejects different instruction bytes",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === undefined,
);

nativeBytes = "01000000";
incompleteExactDecode = true;
let start = queries.length;
assert(
  "an incomplete exact-size decode retries with padding",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === 1 &&
    queries.slice(start).filter((q) => q.startsWith("aoj ")).join(",") ===
      "aoj 1 @ 0x1000,aoj 33 @ 0x1000",
);

opAddr = 4100;
incompleteExactDecode = false;
start = queries.length;
assert(
  "a gap before the analyzed instruction uses the padded query immediately",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === 1 &&
    queries.slice(start).filter((q) => q.startsWith("aoj ")).join(",") ===
      "aoj 33 @ 0x1000",
);

const distant = { addr: 0xbf0, size: 8, bytes: "0087278480a02fb8" };
const next = { addr: 0xbf8, size: 8, bytes: "bf070800209c02a0" };
const entry = { addr: 0x7b8, size: 8 };
const reads: string[] = [];
(globalThis as any).r2.cmd = (command: string) => {
  if (command === "e asm.arch") return "amducode\n";
  if (command.startsWith("agfj")) {
    return JSON.stringify([{
      blocks: [
        { addr: entry.addr, ops: [{ ...entry, val: 0 }] },
        {
          addr: distant.addr,
          ops: [{
            ...distant,
            addr: undefined,
            offset: distant.addr,
            opex: { modeled: false },
          }],
        },
        { addr: next.addr, ops: [next] },
      ],
    }]);
  }
  if (command.startsWith("aoj")) {
    reads.push(command);
    if (command.endsWith("0x7b8")) {
      return JSON.stringify([{ ...entry, val: 12 }]);
    }
    return JSON.stringify([
      {
        ...distant,
        id: 863,
        val: 0x7bf,
        regs_write: [],
        opex: { raw: "0xb82fa08084278700", modeled: true },
      },
      { ...next, bytes: "bad", id: 123, opex: { external: true } },
    ]);
  }
  return "[]";
};
const sparse = new Radare2Client();
const blocks = sparse.getFunctionCFG(entry.addr).blocks;
const op = blocks[1].ops[0];
assert(
  "sparse graph batches adjacent missing blocks",
  reads.join(",") === "aoj 35 @ 0x7b8,aoj 2 @ 0xbf0",
);
assert(
  "preserve explicit fields, raw word and matching decoded ID",
  sparse.getArchitecture() === "amducode" && op.id === 863 &&
    blocks[0].ops[0].val === 0 && op.val === 0x7bf &&
    op.opex?.modeled === false && op.opex.raw === "0xb82fa08084278700" &&
    op.regs_write?.length === 0,
);
assert(
  "sparse reads still require matching bytes",
  blocks[2].ops[0].id === undefined &&
    blocks[2].ops[0].opex === undefined,
);

const graphQueries: string[] = [];
const detailedOp = {
  addr: 4096,
  size: 2,
  bytes: "7400",
  type: "cjmp",
  id: 1,
  mnemonic: "je",
  cond: "eq",
  delay: 0,
  regs_read: ["rflags"],
  opex: { operands: [] },
};
let available = true;
(globalThis as any).r2.cmd = (command: string) => {
  graphQueries.push(command);
  if (command === "agfj+ @ 0x1000" && available) {
    return JSON.stringify([{
      addr: 4096,
      blocks: [
        { addr: 4096, ops: [detailedOp] },
        { addr: 8192, ops: [{ addr: 8192, type: "data", bytes: "ff" }] },
      ],
    }]);
  }
  if (command === "agfj @ 0x1000") {
    return JSON.stringify([{
      blocks: [{ addr: 4096, ops: [{ addr: 4096, size: 2, bytes: "7400" }] }],
    }]);
  }
  if (command.startsWith("aoj ")) return JSON.stringify([detailedOp]);
  return "[]";
};
const direct = new Radare2Client().getFunctionCFG(4096);
assert(
  "detailed sparse graph needs no linear decode",
  direct.blocks[0].ops[0].cond === "eq" &&
    direct.blocks[1].ops[0].type === "data" &&
    !graphQueries.some((q) => q.startsWith("aoj ") || q.startsWith("agfj ")),
);
available = false;
assert(
  "missing detailed command uses legacy graph and exact decode",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].cond === "eq" &&
    graphQueries.includes("aoj 1 @ 0x1000"),
);
