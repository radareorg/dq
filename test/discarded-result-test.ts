import { ArchModel } from "../src/arch/ArchUtils.ts";
import type {
  FunctionCFG,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
import { discardedResult } from "../src/semantics/DiscardedResult.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "rax", offset: 0, size: 64 },
    { name: "eax", offset: 0, size: 32, parent: "rax" },
    { name: "al", offset: 0, size: 8, parent: "rax" },
    { name: "rbx", offset: 64, size: 64 },
  ],
  alias_info: [{ role_str: "R0", reg: "rax" }],
});
const reg = (value: string, rw: number) => ({ type: "reg", value, rw });
const guard: FunctionCFG = {
  blocks: [
    {
      addr: 16,
      succs: [24, 32],
      ops: [
        {
          addr: 16,
          type: "mov",
          opex: { operands: [reg("eax", 2), { type: "mem", rw: 1 }] },
        },
        {
          addr: 20,
          type: "acmp",
          opex: { operands: [reg("al", 1), reg("al", 1)] },
        },
        { addr: 22, type: "cjmp" },
      ],
    },
    { addr: 24, succs: [32], ops: [{ addr: 24, type: "call" }] },
    { addr: 32, succs: [], ops: [{ addr: 32, type: "ret" }] },
  ],
};
const call = { addr: 96, type: "call", size: 5, jump: 16 };
const move = (r: string): InstructionInfo => ({
  addr: 101,
  size: 3,
  opcode: "mov",
  type: "mov",
  opex: { operands: [reg(r, 2), reg("rbx", 1)] },
});
function check(
  expected: boolean,
  name: string,
  tail: InstructionInfo[],
  cfg = guard,
  callers = [96],
) {
  const got = discardedResult(cfg, 16, "rax", arch, {
    getIncomingDirectCallsAt: (_addr, all) => all ? callers : [],
    getOpsAt: (addr) => addr === 96 ? [call, ...tail] : [],
  });
  if (got !== expected) throw new Error(name);
}
check(true, "unused predicate", [move("eax")]);
check(false, "missing caller", [move("eax")], guard, []);
check(false, "second caller unknown", [move("eax")], guard, [96, 108]);
check(false, "partial write", [move("al")]);
check(false, "result is a memory address", [{
  ...move("eax"),
  opex: { operands: [reg("eax", 2), { type: "mem", base: "rax" }] },
}]);
check(false, "conditional kill", [{ ...move("eax"), cond: "ne" }]);
check(false, "read-modify-write", [{
  ...move("eax"),
  opcode: "add",
  opex: { operands: [reg("eax", 3), reg("rbx", 1)] },
}]);
check(false, "deliberate return", [move("eax")], {
  blocks: [...guard.blocks.slice(0, 2), {
    addr: 32,
    succs: [],
    ops: [{ ...move("eax"), addr: 32 }, { addr: 35, type: "ret" }],
  }],
});
check(false, "call forwarding only", [move("eax")], {
  blocks: [{
    addr: 16,
    ops: [{ addr: 16, type: "call" }, { addr: 21, type: "ret" }],
    succs: [],
  }],
});
const store: FunctionCFG = {
  blocks: [{
    addr: 16,
    succs: [],
    ops: [{ addr: 16, type: "store", regs_read: ["r0", "r1"] }, {
      addr: 18,
      type: "ret",
    }],
  }],
};
for (const read of [true, false]) {
  const inferred = discardedResult(store, 16, "r0", new ArchModel(), {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt: () => [call, {
      addr: 101,
      size: 2,
      opcode: "ldr",
      type: "load",
      regs_read: [read ? "r0" : "r1"],
      regs_write: ["r0"],
      opex: {
        operands: [{ type: "reg", value: "r0" }, {
          type: "mem",
          base: read ? "r0" : "r1",
        }],
      },
    }],
  });
  if (inferred === read) throw new Error("ARM result liveness");
}

// A caller may consist entirely of a call and a back edge. Its result
// remains live if the next iteration reads it or forwards it as an input.
const arm = new ArchModel().forFunction({ args: ["r0", "r1"], ret: "r0" });
const poll: FunctionCFG = {
  blocks: [
    {
      addr: 16,
      succs: [24, 32],
      ops: [{ addr: 16, type: "cjmp", regs_read: ["r1"] }],
    },
    {
      addr: 24,
      succs: [32],
      ops: [{
        addr: 24,
        type: "call",
        opcode: "bl",
        jump: 64,
        regs_read: ["pc"],
      }],
    },
    {
      addr: 32,
      succs: [],
      ops: [{ addr: 32, type: "ret", regs_read: ["lr"] }],
    },
  ],
};
for (
  const mode of ["idle", "argument", "forward", "read", "unknown", "opaque"]
) {
  const cfg = structuredClone(poll);
  if (mode === "opaque") delete cfg.blocks[0].ops[0].regs_read;
  if (mode === "read") {
    cfg.blocks[0].ops.unshift({ addr: 15, type: "mov", regs_read: ["r0"] });
  }
  const inferred = discardedResult(cfg, 16, "r0", arm, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt:
      () => [call, { addr: 101, size: 2, type: "jmp", opcode: "b", jump: 96 }],
    getFunctionSignature: () =>
      mode === "unknown" ? null : { argc: mode === "forward" ? 1 : 0 },
  }, mode !== "argument");
  if (inferred !== (mode === "idle")) throw new Error("polling " + mode);
}

// A caller branches to two helpers. One read on either path, a cycle,
// or an opaque call is enough to keep the returned value live.
for (
  const mode of ["both", "taken", "fallthrough", "unknown", "cycle", "returns"]
) {
  const kill = (addr: number, read: boolean): InstructionInfo => ({
    addr,
    opcode: "movs",
    size: 2,
    type: "mov",
    regs_read: read ? ["r0"] : [],
    regs_write: ["r0"],
    opex: { operands: [reg("r0", 2), { type: "imm", value: 0 }] },
  });
  const paths = new Map<number, InstructionInfo[]>([
    [96, [call, {
      addr: 101,
      size: 2,
      type: "cjmp",
      opcode: "beq",
      regs_read: ["zf"],
      jump: 128,
    }, kill(103, mode === "fallthrough")]],
    [128, [{
      addr: 128,
      size: 4,
      type: "call",
      opcode: "bl",
      regs_read: ["pc"],
      jump: 144,
    }]],
    [144, [{
      addr: 144,
      size: 2,
      type: "push",
      opcode: "push",
      regs_read: ["sp", "lr"],
    }, kill(146, mode === "taken")]],
  ]);
  if (mode === "cycle") {
    paths.set(144, [{
      addr: 144,
      size: 2,
      type: "jmp",
      opcode: "b",
      jump: 128,
    }]);
  }
  if (mode === "unknown") paths.delete(144);
  if (mode === "returns") {
    paths.set(144, [{
      addr: 144,
      size: 2,
      type: "ret",
      opcode: "bx",
      regs_read: ["lr"],
    }]);
  }
  const inferred = discardedResult(store, 16, "r0", arm, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt: (at) => paths.get(at) ?? [],
  });
  if (inferred !== (mode === "both")) throw Error("branch and helper " + mode);
}

for (const noreturn of [true, false, undefined]) {
  const cfg = structuredClone(guard);
  const exit = cfg.blocks[1];
  exit.succs = [];
  exit.ops[0].jump = 64;
  const got = discardedResult(cfg, 16, "rax", arch, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt: () => [call, move("eax")],
    getFunctionSignature: (at) => at === 64 ? { noreturn } : null,
  });
  if (got !== (noreturn === true)) {
    throw Error("non-returning exit " + noreturn);
  }
}

for (const mode of ["kill", "save", "variadic", "partial", "unknown"]) {
  const next = { addr: 101, type: "call", size: 5, opcode: "call", jump: 200 };
  const prologue: InstructionInfo[] = [
    { addr: 200, size: 4, type: "null", opcode: "endbr64" },
    {
      addr: 204,
      size: 1,
      type: "rpush",
      opcode: "push",
      opex: { operands: [reg(mode === "save" ? "rax" : "rbp", 1)] },
    },
    mode === "variadic"
      ? {
        addr: 205,
        size: 2,
        type: "acmp",
        opcode: "test",
        opex: { operands: [reg("al", 1), reg("al", 1)] },
      }
      : { ...move(mode === "partial" ? "al" : "eax"), addr: 205 },
  ];
  const inferred = discardedResult(guard, 16, "rax", arch, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt: (at) =>
      at === 96
        ? [call, next]
        : at === 200 && mode !== "unknown"
        ? prologue
        : [],
  });
  if (inferred !== (mode === "kill")) throw Error("x86 prologue " + mode);
}

for (
  const mode of [
    "discard",
    "inverse",
    "search",
    "self",
    "read",
    "read-high",
    "partial",
    "float",
    "narrow",
    "uncertain",
    "pointer",
    "literal",
    "forwarded",
  ]
) {
  const x86 = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "eax", offset: 0, size: 32 },
      { name: "al", offset: 0, size: 8, parent: "eax" },
      { name: "edx", offset: 32, size: 32 },
      { name: "ebx", offset: 64, size: 32 },
    ],
    alias_info: [{ role_str: "R0", reg: "eax" }],
  });
  const result = mode === "narrow" ? "al" : "eax";
  const cfg: FunctionCFG = {
    blocks: [
      { addr: 16, succs: [32], ops: [{ addr: 16, type: "jmp" }] },
      {
        addr: 24,
        succs: mode === "pointer" ? [48] : [28],
        ops: [{ addr: 24, type: "store" }],
      },
      {
        addr: 28,
        succs: [32],
        ops: [{ addr: 28, type: "jmp" }],
      },
      {
        addr: 32,
        succs: [24, 48],
        ops: [
          {
            addr: 32,
            type: "mov",
            opex: {
              operands: [reg("eax", 2), {
                type: mode === "literal" ? "imm" : "mem",
                rw: 1,
              }],
            },
          },
          {
            addr: 36,
            type: "acmp",
            opcode: "test",
            opex: { operands: [reg(result, 1), reg(result, 1)] },
          },
          {
            addr: 38,
            type: "cjmp",
            opcode: mode === "inverse" || mode === "search" ? "je" : "jne",
            jump: mode === "inverse" ? 48 : 24,
          },
        ],
      },
      {
        addr: 48,
        succs: [],
        ops: [{
          addr: 48,
          type: mode === "forwarded" ? "call" : "nop",
          opcode: mode === "float" ? "fld" : "nop",
        }, { addr: 50, type: "ret" }],
      },
    ],
  };
  const kill = move(mode === "partial" ? "al" : "eax");
  if (mode === "read" || mode === "read-high") {
    kill.opex!.operands![1] = reg(mode === "read" ? "eax" : "edx", 1);
  }
  if (mode === "self") {
    kill.opex!.operands![1] = reg("eax", 1);
    kill.regs_write = ["eax"];
  }
  const got = discardedResult(cfg, 16, "eax", x86, {
    getIncomingDirectCallsAt: () => mode === "uncertain" ? [96, 108] : [96],
    getOpsAt: (addr) => addr === 96 ? [call, kill] : [],
  });
  if (got !== (mode === "discard" || mode === "inverse")) {
    throw Error("cdecl return " + mode);
  }
}
console.log(
  "PASS cdecl loop predicates require an unused full return register",
);

for (const opcode of ["cpsid i", "isb sy", "cpsid if", "unrecognized"]) {
  const cfg = structuredClone(poll);
  cfg.blocks[1].ops.push({ addr: 28, type: "null", opcode, regs_read: [] });
  const inferred = discardedResult(cfg, 16, "r0", arm, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt:
      () => [call, { addr: 101, size: 2, type: "jmp", opcode: "b", jump: 96 }],
    getFunctionSignature: () => ({ argc: 0 }),
  }, true);
  if (inferred !== ["cpsid i", "isb sy"].includes(opcode)) {
    throw Error("system effect " + opcode);
  }
}

for (
  const mode of [
    "all",
    "read",
    "callee",
    "missing",
    "partial",
    "copy",
    "opaque",
    "cycle",
    "owner",
    "narrow",
  ]
) {
  const invoke = (addr: number, jump: number) => ({
    addr,
    jump,
    opcode: "bl",
    size: 4,
    type: "call",
  });
  const cfg: FunctionCFG = {
    blocks: [
      {
        addr: 16,
        succs: [32, 40],
        ops: [
          invoke(16, 256),
          {
            addr: 20,
            opcode: "mov",
            type: "mov",
            opex: {
              operands: [reg("r3", 2), reg(mode === "copy" ? "r2" : "r0", 1)],
            },
          },
          {
            addr: 22,
            opcode: "cmp",
            type: "cmp",
            opex: { operands: [reg("r3", 1), { type: "imm", value: 0 }] },
          },
          { addr: 24, opcode: "bne", type: "cjmp", jump: 40 },
        ],
      },
      { addr: 32, succs: [40], ops: [invoke(32, 272)] },
      {
        addr: 40,
        succs: [],
        ops: [{ addr: 40, type: "ret", opcode: "bx lr" }],
      },
    ],
  };
  const kill = (addr: number): InstructionInfo => ({
    addr,
    type: "mov",
    opcode: "movs",
    size: 2,
    regs_read: [],
    regs_write: ["r0"],
    opex: { operands: [reg("r0", 2), { type: "imm", value: 1 }] },
  });
  const uncertain = kill(148);
  if (mode === "read") uncertain.regs_read = ["r0"];
  if (mode === "opaque") delete uncertain.regs_read;
  if (mode === "partial") uncertain.cond = "eq";
  if (mode === "narrow") uncertain.opcode = "movt";
  if (mode === "callee") Object.assign(uncertain, invoke(148, 512));
  if (mode === "cycle") {
    Object.assign(uncertain, { type: "jmp", opcode: "b", jump: 148 });
  }
  const ops: InstructionInfo[] = [
    invoke(96, 16),
    {
      addr: 100,
      type: "ret",
      opcode: "bx lr",
      size: 2,
      regs_read: ["lr"],
      regs_write: ["pc"],
    },
    invoke(112, 80),
    kill(116),
    invoke(144, 80),
    uncertain,
  ];
  const inferred = discardedResult(cfg, 16, "r0", arm, {
    getIncomingDirectCallsAt: (a, all) =>
      !all
        ? []
        : a === 16
        ? [96]
        : a === 80 && mode !== "missing"
        ? [112, 144]
        : [],
    getFunctionAt: (a) => ({
      name: "wrapper",
      callconv: "arm32",
      addr: a === 100 && mode === "owner" ? 82 : 80,
      size: 22,
    }),
    getOpsAt: (a, count) => ops.filter((o) => o.addr >= a).slice(0, count),
  });
  if (inferred !== (mode === "all")) {
    throw Error("forwarded ARM result " + mode);
  }
}
for (const mode of ["cbz", "cbnz", "other", "wrong target", "used"]) {
  const cfg = structuredClone(guard);
  cfg.blocks[0].ops = [
    { addr: 16, type: "call", opcode: "bl", jump: 64, size: 4 },
    {
      addr: 20,
      type: "cjmp",
      opcode: mode === "cbnz" ? "cbnz" : "cbz",
      jump: mode === "wrong target" ? 80 : 32,
      opex: {
        operands: [reg(mode === "other" ? "r1" : "r0", 1), {
          type: "imm",
          value: 32,
        }],
      },
    },
  ];
  const inferred = discardedResult(cfg, 16, "r0", arm, {
    getIncomingDirectCallsAt: () => [96],
    getOpsAt: () => [call, {
      addr: 101,
      size: 2,
      opcode: "ldrh",
      type: "load",
      regs_read: [mode === "used" ? "r0" : "r4"],
      regs_write: ["r0"],
      opex: {
        operands: [reg("r0", 2), {
          type: "mem",
          base: mode === "used" ? "r0" : "r4",
        }],
      },
    }],
  });
  if (inferred !== ["cbz", "cbnz"].includes(mode)) {
    throw Error("combined branch " + mode);
  }
}
for (
  const mode of [
    "argument",
    "soft",
    "returned",
    "consumed",
    "alias",
    "forwarded",
    "missing cfg",
    "unknown",
  ]
) {
  const cfg = structuredClone(guard);
  const invoke: InstructionInfo = {
    addr: 16,
    size: 4,
    type: "call",
    opcode: "bl",
    jump: 64,
  };
  const put: InstructionInfo = {
    addr: 24,
    size: 4,
    type: "mov",
    opcode: "vmov.f32 s0, s16",
    opex: { operands: [reg("s0", 2), reg("s16", 1)] },
  };
  const get: InstructionInfo = {
    addr: 32,
    size: 4,
    type: "mov",
    opcode: "vmov.f32 s16, s0",
    opex: { operands: [reg("s16", 2), reg("s0", 1)] },
  };
  cfg.blocks[0].ops = [invoke, {
    addr: 20,
    type: "cjmp",
    opcode: "cbz r0, 40",
    jump: 32,
    opex: { operands: [reg("r0", 1)] },
  }];
  cfg.blocks[1].ops = [put, { ...invoke, addr: 28, jump: 80 }, get];
  if (mode === "returned") cfg.blocks[1].ops.push(put);
  if (mode === "alias") {
    cfg.blocks[1].ops.push({ ...put, opcode: "vmov.f64 d0, d8" });
  }
  const leaf: FunctionCFG = {
    blocks: [{
      addr: 64,
      succs: [],
      ops: [...(mode === "forwarded" ? [put] : []), {
        addr: 68,
        type: "ret",
        opcode: "bx lr",
      }],
    }],
  };
  const inferred = discardedResult(cfg, 16, "r0", arm, {
    usesArmHardFloat: () => mode !== "soft",
    getIncomingDirectCallsAt: () => [96],
    getFunctionCFG: mode === "unknown" ? undefined : () => {
      if (mode === "missing cfg") throw Error("unanalyzed target");
      return leaf;
    },
    getOpsAt: () => [
      { ...invoke, addr: 96, jump: 16 },
      {
        addr: 100,
        size: 2,
        type: "mov",
        opcode: "movs r0, 1",
        regs_read: [],
        regs_write: ["r0"],
        opex: { operands: [reg("r0", 2)] },
      },
      mode === "consumed" ? { ...get, addr: 102 } : { ...invoke, addr: 102 },
    ],
  });
  if (inferred !== (mode === "argument")) throw Error("float result " + mode);
}
for (
  const mode of [
    "saved",
    "used",
    "narrow",
    "other",
    "always",
    "straight",
    "indexed",
  ]
) {
  const cfg: FunctionCFG = {
    blocks: [
      {
        addr: 16,
        succs: mode === "always" ? [24] : [24, 40],
        ops: [{ addr: 16, type: "cjmp" }],
      },
      { addr: 24, succs: [32], ops: [{ addr: 24, type: "call" }] },
      {
        addr: 32,
        succs: mode === "straight" ? [40] : [24, 40],
        ops: [
          {
            addr: 32,
            type: "add",
            opcode: "add",
            opex: { operands: [reg("rax", 3), { type: "imm", value: 1 }] },
          },
          {
            addr: 34,
            type: "mov",
            opcode: "mov",
            opex: {
              operands: [{
                type: "mem",
                base: mode === "indexed" ? "rax" : "rbx",
                rw: 2,
                size: mode === "narrow" ? 4 : 8,
              }, reg(mode === "other" ? "rcx" : "rax", 1)],
            },
          },
          { addr: 37, type: "cjmp" },
        ],
      },
      { addr: 40, succs: [], ops: [{ addr: 40, type: "ret" }] },
    ],
  };
  const notes: string[] = [];
  const got = discardedResult(
    cfg,
    16,
    "rax",
    arch,
    {
      getIncomingDirectCallsAt: () => [96],
      getOpsAt: () => [call, move(mode === "used" ? "rbx" : "rax")],
    },
    false,
    notes,
  );
  if (
    got !== (mode === "saved") || got !== notes.join().includes("undefined")
  ) throw Error("saved step " + mode);
}

for (
  const mode of [
    "discard",
    "used",
    "forward",
    "conditional",
    "unmarked",
    "restored",
    "defined",
    "reads",
  ]
) {
  const ops: InstructionInfo[] = [
    {
      addr: 24,
      type: "rcall",
      opcode: "blx r3",
      cond: mode === "conditional" ? "ne" : "al",
      opex: { operands: [reg("r3", 1)] },
    },
    {
      addr: 26,
      type: "mov",
      opcode: "movs r2, 1",
      regs_read: [],
      regs_write: ["r2"],
      opex: { operands: [reg("r2", 2), { type: "imm", value: 1 }] },
    },
    {
      addr: 28,
      type: "store",
      opcode: "strb r2, [r5]",
      regs_read: mode === "reads" ? ["r2", "r0"] : ["r2", "r5"],
      regs_write: [],
      opex: {
        operands: [reg(mode === "unmarked" ? "r3" : "r2", 1), {
          type: "mem",
          base: "r5",
        }],
      },
    },
    {
      addr: 30,
      type: "ret",
      opcode: "pop {pc}",
      regs_read: ["sp"],
      regs_write: mode === "restored" ? ["r0", "pc"] : ["pc"],
    },
  ];
  if (mode === "forward") ops.splice(1, 2);
  const cfg: FunctionCFG = {
    blocks: [
      { addr: 16, succs: [22, 24], ops: [{ addr: 16, type: "cjmp" }] },
      { addr: 22, succs: [], ops: [{ addr: 22, type: "ret" }] },
      { addr: 24, succs: [], ops },
    ],
  };
  if (mode === "defined") {
    cfg.blocks[0].ops.unshift({ addr: 16, type: "mov", regs_write: ["r0"] });
  }
  const notes: string[] = [];
  const got = discardedResult(
    cfg,
    16,
    "r0",
    arm,
    {
      getIncomingDirectCallsAt: () => [96],
      getOpsAt: () => [
        { addr: 96, size: 4, type: "call", opcode: "bl", jump: 16 },
        {
          addr: 100,
          size: 2,
          type: "mov",
          opcode: "mov",
          regs_write: ["r0"],
          regs_read: mode === "used" ? ["r0"] : ["r4"],
          opex: { operands: [reg("r0", 2), reg("r4", 1)] },
        },
      ],
    },
    false,
    notes,
  );
  if (
    got !== (mode === "discard") || got !== notes.join().includes("undefined")
  ) throw Error("callback store " + mode);
}

for (
  const mode of [
    "void",
    "value",
    "unknown",
    "inferred",
    "writes",
    "reads",
    "cycle",
    "gap",
    "partial",
    "no bypass",
    "declared",
    "foreign",
    "tail-only",
  ]
) {
  const cfg: FunctionCFG = {
    blocks: [
      { addr: 16, succs: [24, 32], ops: [{ addr: 16, type: "cjmp" }] },
      { addr: 24, succs: [], ops: [{ addr: 24, type: "ret" }] },
      {
        addr: 32,
        succs: [],
        ops: [{ addr: 32, type: "call", opcode: "call" }, {
          addr: 37,
          type: "jmp",
          opcode: "jmp",
          jump: 64,
        }],
      },
    ],
  };
  if (mode === "no bypass") {
    cfg.blocks[0].ops.unshift({ addr: 16, type: "call" });
  }
  if (mode === "tail-only") {
    cfg.blocks[1].ops = [{ addr: 24, type: "jmp", opcode: "jmp", jump: 64 }];
  }
  const helper: InstructionInfo[] = [
    {
      addr: 64,
      size: 2,
      type: "cjmp",
      opcode: "je",
      jump: mode === "cycle" ? 64 : 80,
    },
    {
      addr: 66,
      size: 3,
      type: "mov",
      opcode: "mov",
      opex: {
        operands: [reg(mode === "writes" ? "eax" : "edi", 2), reg("edx", 1)],
      },
    },
    { addr: 69, size: 1, type: "ret", opcode: "ret" },
    { addr: 80, size: 5, type: "call", opcode: "call", jump: 160 },
    {
      addr: mode === "gap" ? 86 : 85,
      size: 2,
      type: "mov",
      opcode: "mov",
      opex: {
        operands: [reg(mode === "partial" ? "al" : "edi", 2), reg("edx", 1)],
      },
    },
    { addr: 87, size: 1, type: "ret", opcode: "ret" },
  ];
  const notes: string[] = [];
  const ok = discardedResult(
    cfg,
    16,
    "rax",
    arch,
    {
      getIncomingDirectCallsAt: () => [96],
      getFunctionAt: (addr) => ({
        addr,
        size: 24,
        callconv: "amd64",
        name: addr === 160 && mode !== "foreign" ? "sym.imp.sink" : "helper",
      }),
      getFunctionType: (name) =>
        name === "helper"
          ? (mode === "declared" ? { ret: "int" } : null)
          : mode === "unknown"
          ? null
          : {
            ret: mode === "value" ? "int" : "void",
            reflowInferredSignature: mode === "inferred",
          },
      getOpsAt: (addr, n) =>
        addr === 96
          ? [call, move(mode === "reads" ? "rbx" : "eax")]
          : helper.filter((o) => o.addr >= addr).slice(0, n),
    },
    false,
    notes,
  );
  if (
    ok !== (mode === "void") || ok !== notes.join().includes("undefined")
  ) throw Error("tail " + mode);
}
