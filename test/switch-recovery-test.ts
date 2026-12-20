// test/switch-recovery-test.ts
// Focused tests for CFG-level switch recovery provenance.

import { SwitchRecoveryPass } from "../src/passes/SwitchRecoveryPass.ts";
import { FunctionCFG } from "../src/r2/RadareInterface.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const r2SwitchCfg = (): FunctionCFG => ({
  blocks: [{
    addr: 0x100,
    size: 8,
    ops: [
      { addr: 0x100, size: 4, mnemonic: "nop" },
      { addr: 0x104, size: 4, mnemonic: "br", opcode: "br x8" },
    ],
    succs: [],
    rawSwitchOp: {
      addr: 0x104,
      minval: 0,
      maxval: 1,
      defval: 0x140,
      daddr: 0x500,
      dsize: 4,
      amount: 2,
      cases: [
        { value: 0, jump: 0x120 },
        { value: 1, jump: 0x130 },
      ],
    },
    provenance: ["r2-agfj"],
  }],
});

const r2Switch = new SwitchRecoveryPass({
  getOpsAt: (addr: number) => [{
    addr,
    size: 4,
    type: "ret",
    mnemonic: "ret",
  }],
}).recover(r2SwitchCfg());
const r2SwitchBlock = r2Switch.blocks.find((block) => block.addr === 0x100)!;
const r2CaseBlock = r2Switch.blocks.find((block) => block.addr === 0x120)!;

assert(
  "r2 switch op becomes high-confidence switch",
  r2SwitchBlock.switchOp?.confidence === "high",
);
assert(
  "r2 switch op records provenance",
  r2SwitchBlock.switchOp?.provenance?.includes("r2-switch-op") === true,
);
assert(
  "r2 switch cases materialize blocks with provenance",
  r2CaseBlock.provenance?.includes("r2-switch-op") === true,
);
assert(
  "r2 switch keeps its default CFG successor",
  r2SwitchBlock.succs.includes(0x140),
);
assert(
  "r2 switch table metadata is normalized",
  r2SwitchBlock.switchOp?.tableAddr === 0x500 &&
    r2SwitchBlock.switchOp?.tableElemSize === 4 &&
    r2SwitchBlock.switchOp?.tableCount === 2,
);

for (
  const opcode of [
    "ldr x2, [sp, 16]",
    "ldr x2, [x3]",
    "ldr x2, [x3, x1, lsl 3]",
  ]
) {
  const cfg = r2SwitchCfg();
  cfg.blocks[0].ops[0] = { addr: 0x100, size: 4, opcode };
  const sw = new SwitchRecoveryPass().recover(cfg).blocks[0].switchOp;
  assert(
    "check indexed loads without mistaking spills for tables " + opcode,
    sw?.confidence === (opcode.includes("lsl") ? "low" : "high"),
  );
}

const arm64Cfg = (): FunctionCFG => ({
  blocks: [
    {
      addr: 0x100,
      size: 8,
      jump: 0x200,
      fail: 0x110,
      ops: [
        {
          addr: 0x100,
          size: 4,
          type: "cmp",
          mnemonic: "cmp",
          opcode: "cmp x0, 2",
          val: 2,
        },
        { addr: 0x104, size: 4, type: "cjmp", mnemonic: "b.hi" },
      ],
      succs: [],
      provenance: ["r2-agfj"],
    },
    {
      addr: 0x110,
      size: 20,
      ops: [
        {
          addr: 0x110,
          size: 4,
          mnemonic: "adr",
          opcode: "adr x10, 0x500",
          ptr: 0x500,
        },
        {
          addr: 0x114,
          size: 4,
          mnemonic: "adr",
          opcode: "adr x8, 0x300",
          ptr: 0x300,
        },
        {
          addr: 0x118,
          size: 4,
          mnemonic: "ldrb",
          opcode: "ldrb w9, [x10, x0]",
          refs: [{ addr: 0x500, type: "DATA" }],
        },
        {
          addr: 0x11c,
          size: 4,
          mnemonic: "add",
          opcode: "add x8, x8, x9, lsl 2",
        },
        { addr: 0x120, size: 4, mnemonic: "br", opcode: "br x8" },
      ],
      succs: [],
      provenance: ["r2-agfj"],
    },
    {
      addr: 0x200,
      size: 4,
      ops: [{ addr: 0x200, size: 4, type: "ret", mnemonic: "ret" }],
      succs: [],
      provenance: ["r2-agfj"],
    },
  ],
});

const arm64Switch = new SwitchRecoveryPass({
  readHex: (addr: number, size: number) =>
    addr === 0x500 && size === 3 ? "000102" : "",
  getOpsAt: (addr: number) => [{
    addr,
    size: 4,
    type: "ret",
    mnemonic: "ret",
  }],
}).recover(arm64Cfg());
const arm64SwitchBlock = arm64Switch.blocks.find((block) =>
  block.addr === 0x110
)!;

assert(
  "arm64 byte jump table becomes switch",
  arm64SwitchBlock.switchOp?.cases.length === 3,
);
assert(
  "arm64 jump table records provenance",
  arm64SwitchBlock.switchOp?.provenance?.includes("arm64-jump-table") === true,
);
assert(
  "arm64 jump table carries default address",
  arm64SwitchBlock.switchOp?.defaultAddr === 0x200,
);

// A page address can feed a distinct register holding the table pointer.
// The original page remains available to other users.
for (const clobber of [false, true]) {
  const cfg = arm64Cfg();
  const table = cfg.blocks[1];
  const prefix = [
    { opcode: "adrp x11, 0x4000" },
    ...(clobber ? [{ opcode: "mov w11, 0" }] : []),
    { opcode: "add x10, x11, 0x500" },
  ];
  const ops = [...prefix, ...table.ops.slice(1)];
  table.ops = ops.map((op, i) => ({
    ...op,
    addr: table.addr + i * 4,
    size: 4,
  }));
  table.size = ops.length * 4;
  const result = new SwitchRecoveryPass({
    readHex: (at) => at === 0x4500 ? "000102" : "",
  }).recover(cfg);
  const sw = result.blocks.find((b) => b.addr === table.addr)?.switchOp;
  assert(
    "split table address with clobber " + clobber,
    clobber ? !sw : sw?.tableAddr === 0x4500 &&
      sw.checkedIndex?.setup.join() === [0x114, 0x118, 0x11c, 0x120].join(),
  );
}

for (const opcode of ["mov w19, 40", "mov w0, 40", "mov w10, 40", "bl 0x880"]) {
  const cfg = arm64Cfg();
  const table = cfg.blocks[1];
  table.ops.splice(1, 0, { addr: 0x114, size: 4, opcode });
  table.size = table.size! + 4;
  for (const op of table.ops.slice(2)) op.addr += 4;
  const result = new SwitchRecoveryPass({ readHex: () => "000102" }).recover(
    cfg,
  );
  const checked = result.blocks.find((b) => b.addr === table.addr)?.switchOp
    ?.checkedIndex;
  assert(
    "dispatch with " + opcode,
    opcode === "mov w19, 40"
      ? checked?.setup.join() === [0x110, 0x118, 0x11c, 0x120].join()
      : !checked,
  );
}

// Signed-offset variant (adr base + ldrsw scaled load + add + br). All ops
// carry ONLY structured opex operands — no opcode text — proving the
// detector no longer needs its disasm-text regexes.
const signedOffsetCfg = (): FunctionCFG => ({
  blocks: [{
    addr: 0x3f8,
    size: 8,
    jump: 0x400,
    fail: 0x420,
    succs: [],
    ops: [
      {
        addr: 0x3f8,
        size: 4,
        mnemonic: "cmp",
        opex: {
          operands: [{ type: "reg", value: "x1" }, { type: "imm", value: 3 }],
        },
      },
      { addr: 0x3fc, size: 4, mnemonic: "b.lo" },
    ],
  }, {
    addr: 0x400,
    size: 20,
    ops: [
      {
        addr: 0x400,
        size: 4,
        mnemonic: "adr",
        ptr: 0x600,
        opex: { operands: [{ type: "reg", value: "x9" }] },
      },
      {
        addr: 0x404,
        size: 4,
        mnemonic: "adr",
        ptr: 0x300,
        opex: {
          operands: [{ type: "reg", value: "x8" }, {
            type: "imm",
            value: 0x300,
          }],
        },
      },
      {
        addr: 0x408,
        size: 4,
        mnemonic: "ldrsw",
        refs: [{ addr: 0x600, type: "DATA" }],
        opex: {
          operands: [{ type: "reg", value: "x1" }, {
            type: "mem",
            base: "x9",
            index: "x1",
            shift: { type: "lsl", value: 2 },
          }],
        },
      },
      {
        addr: 0x40c,
        size: 4,
        mnemonic: "add",
        opex: {
          operands: [
            { type: "reg", value: "x1" },
            { type: "reg", value: "x8" },
            { type: "reg", value: "x1" },
          ],
        },
      },
      {
        addr: 0x410,
        size: 4,
        mnemonic: "br",
        opex: { operands: [{ type: "reg", value: "x1" }] },
      },
    ],
    succs: [],
    provenance: ["r2-agfj"],
  }],
});

const signedOffsetSwitch = new SwitchRecoveryPass({
  // 3 little-endian signed 32-bit table entries: +0x10, +0x20, -0x8
  readHex: (addr: number, size: number) =>
    addr === 0x600 && size === 12 ? "1000000020000000f8ffffff" : "",
  getOpsAt: (addr: number) => [{
    addr,
    size: 4,
    type: "ret",
    mnemonic: "ret",
  }],
}).recover(signedOffsetCfg());
const signedOffsetBlock = signedOffsetSwitch.blocks.find((block) =>
  block.addr === 0x400
)!;

assert(
  "signed-offset jump table becomes switch from opex operands only",
  signedOffsetBlock.switchOp?.cases.length === 3,
);
assert(
  "signed-offset entries apply the adr base with their sign",
  signedOffsetBlock.switchOp?.cases[0].jump === 0x310 &&
    signedOffsetBlock.switchOp?.cases[1].jump === 0x320 &&
    signedOffsetBlock.switchOp?.cases[2].jump === 0x2f8,
);
assert(
  "signed-offset table facts are recorded",
  signedOffsetBlock.switchOp?.tableAddr === 0x600 &&
    signedOffsetBlock.switchOp?.tableElemSize === 4,
);

for (
  const change of [
    "truncated",
    "wrongIndex",
    "clobber",
    "signedGuard",
    "polarity",
    "mask",
    "scale",
    "differentBase",
    "otherPred",
  ]
) {
  const cfg = arm64Cfg();
  const [guard, table] = cfg.blocks;
  const [address, base, load, add] = table.ops;
  switch (change) {
    case "wrongIndex":
      load.opcode = "ldrb w9, [x10, x1]";
      break;
    case "clobber":
      address.opcode = "adr x0, 0x500";
      break;
    case "signedGuard":
      guard.ops[1].mnemonic = "b.gt";
      break;
    case "polarity":
      guard.ops[1].mnemonic = "b.ls";
      break;
    case "mask":
      guard.ops[0].mnemonic = "and";
      break;
    case "scale":
      add.opcode = "add x8, x8, x9, lsl 1";
      break;
    case "differentBase":
      base.opcode = "adr x18, 0x300";
      break;
    case "otherPred":
      cfg.blocks.push({ addr: 0x90, ops: [], succs: [table.addr] });
      break;
  }
  const recovered = new SwitchRecoveryPass({
    readHex: () => change === "truncated" ? "0001" : "000102",
  }).recover(cfg);
  assert(
    "reject byte table " + change,
    !recovered.blocks.find((b) => b.addr === table.addr)?.switchOp,
  );
}
for (const mode of ["missingAdd", "truncated", "unaligned", "big", "ordinal"]) {
  const cfg = signedOffsetCfg();
  if (mode === "missingAdd") cfg.blocks[1].ops.splice(3, 1);
  if (mode === "ordinal") cfg.blocks[1].ops[2].opex!.operands![1].index = 1;
  const recovered = new SwitchRecoveryPass({
    getByteOrder: () => mode === "big" ? "big" : "little",
    readHex: () =>
      mode === "ordinal"
        ? "1000000020000000f8ffffff"
        : mode === "big"
        ? "0000001000000020fffffff8"
        : mode === "truncated"
        ? "1000000020000000"
        : "1000000020000000f9ffffff",
  }).recover(cfg);
  const sw = recovered.blocks.find((b) => b.addr === 0x400)?.switchOp;
  assert(
    "signed offset " + mode,
    mode === "big" ? sw?.cases[2].jump === 0x2f8 : !sw,
  );
}

// The data pointer is dead at LDRSW. ADR can reuse its register for a
// different code base. The redundant CSEL is safe only within the guard.
for (
  const mode of [
    "ok",
    "base",
    "index",
    "limit",
    "condition",
    "guard",
    "clobber",
  ]
) {
  const cfg = signedOffsetCfg();
  const [guard, table] = cfg.blocks;
  if (mode === "guard") guard.ops[1].mnemonic = "b.hi";
  const ops = [
    mode === "limit" ? "cmp x1, 1" : "cmp x1, 2",
    mode === "index"
      ? "csel x1, x2, xzr, ls"
      : mode === "condition"
      ? "csel x1, x1, xzr, hi"
      : "csel x1, x1, xzr, ls",
    "adr x4, 0x600",
    "ldrsw x5, [x4, x1, lsl 2]",
    mode === "base"
      ? "adr x7, 0x300"
      : mode === "clobber"
      ? "adr x5, 0x300"
      : "adr x4, 0x300",
    "add x5, x4, x5",
    "br x5",
  ];
  table.size = ops.length * 4;
  table.ops = ops.map((opcode, i) => ({
    opcode,
    addr: table.addr + 4 * i,
    size: 4,
  }));
  const result = new SwitchRecoveryPass({
    readHex: (at, n) =>
      at === 0x600 && n === 12 ? "1000000020000000f8ffffff" : "",
  }).recover(cfg);
  const sw = result.blocks.find((b) => b.addr === table.addr)?.switchOp;
  assert(
    "signed offset with late code base " + mode,
    mode === "ok"
      ? sw?.tableBase === 0x300 && sw.cases[2].jump === 0x2f8 &&
        sw.checkedIndex?.selector === "x1" &&
        sw.checkedIndex.setup.join() ===
          table.ops.slice(0, -1).map((o) => o.addr).join()
      : !sw,
  );
}

// A raw switchop must agree with the decoded bound, selector, bytes and
// every destination. The input labels need not be sorted.
for (
  const mode of [
    "ok",
    "cleared",
    "highBits",
    "count",
    "short",
    "target",
    "duplicate",
    "width",
    "default",
  ]
) {
  const cfg = arm64Cfg();
  const [guard, table] = cfg.blocks;
  if (mode === "cleared" || mode === "highBits") {
    table.ops[2].refs = [{ type: "DATA", addr: 0x59e }];
    guard.ops[0].opcode = "cmp w0, 2";
    if (mode === "cleared") {
      guard.addr -= 4;
      guard.ops.unshift({
        addr: guard.addr,
        size: 4,
        opcode: "and w0, w0, 15",
      });
    }
  }
  table.rawSwitchOp = {
    addr: 0x120,
    daddr: 0x500,
    dsize: mode === "width" ? 4 : 1,
    amount: mode === "count" ? 2 : 3,
    defval: mode === "default" ? 0x204 : 0x200,
    cases: [{ value: 2, jump: 0x300 }, {
      value: mode === "duplicate" ? 2 : 0,
      jump: 0x300,
    }, { value: 1, jump: mode === "target" ? 0x304 : 0x308 }],
  };
  const recovered = new SwitchRecoveryPass({
    readHex: () => mode === "short" ? "0002" : "000200",
  }).recover(cfg);
  const info = recovered.blocks.find((b) => b.addr === table.addr)?.switchOp;
  assert(
    "check raw switchop " + mode,
    mode === "ok" || mode === "cleared"
      ? info?.confidence === "high" &&
        info.checkedIndex?.selector === (mode === "ok" ? "x0" : "w0")
      : info?.confidence === "low" && !info.checkedIndex,
  );
}

for (const mode of ["big", "unsafe", "stride", "width", "unaligned", "bound"]) {
  const cfg = signedOffsetCfg();
  const [guard, table] = cfg.blocks;
  const load = table.ops[2];
  load.mnemonic = "ldr";
  const [dst, mem] = load.opex!.operands!;
  mem.shift!.value = mode === "stride" ? 2 : 3;
  if (mode === "width") dst.value = "w1";
  if (mode === "bound") guard.ops[0].opex!.operands![0].value = "w1";
  const last = mode === "unsafe"
    ? "0020000000000001"
    : mode === "unaligned"
    ? "fffffffffffffff9"
    : "fffffffffffffff8";
  const sw = new SwitchRecoveryPass({
    getByteOrder: () => "big",
    readHex: () => "00000000000000100000000000000020" + last,
  }).recover(cfg).blocks.find((b) => b.addr === 0x400)?.switchOp;
  assert(
    "doubleword table " + mode,
    mode === "big"
      ? sw?.cases[2].jump === 0x2f8 && sw.tableElemSize === 8
      : !sw,
  );
}

{
  const cfg = r2SwitchCfg();
  cfg.blocks[0].rawSwitchOp!.amount = 3;
  const sw = new SwitchRecoveryPass().recover(cfg).blocks[0].switchOp;
  assert(
    "partial raw table retains bound and targets",
    sw?.confidence === "low" &&
      sw.tableCount === 3 && sw.cases.length === 2,
  );
}

// Linear decoding can read through a return or into the next arm. Stop
// at the first transfer, including a real fallthrough into the default.
{
  const result = new SwitchRecoveryPass({
    getOpsAt: (addr) => {
      if (addr === 0x120) {
        return [
          { addr, size: 4, type: "ret", opcode: "ret" },
          {
            addr: addr + 4,
            size: 4,
            type: "call",
            opcode: "bl skipped",
            jump: 0x4000,
          },
        ];
      }
      if (addr === 0x130) {
        return Array.from({ length: 6 }, (_, i) => ({
          addr: addr + 4 * i,
          size: 4,
          type: "call",
          opcode: "bl helper",
          jump: 0x5000,
        }));
      }
      return [{ addr, size: 4, opcode: "nop" }, {
        addr: addr + 8,
        size: 4,
        type: "ret",
        opcode: "ret",
      }];
    },
  }).recover(r2SwitchCfg());
  const at = (addr: number) => result.blocks.find((b) => b.addr === addr);
  assert(
    "stop at the first return",
    at(0x120)?.ops.length === 1 && at(0x120)?.jump === undefined,
  );
  assert(
    "call before default keeps its fallthrough",
    at(0x130)?.ops.length === 4 &&
      at(0x130)?.jump === 0x140,
  );
  assert("a decode gap leaves an unresolved target", !at(0x140));
}
