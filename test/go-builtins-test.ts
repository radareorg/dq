import { identifyGoBuiltin } from "../src/semantics/GoBuiltins.ts";
import { goSlots } from "../src/semantics/GoABI.ts";
import { GoKind, type GoType } from "../src/semantics/GoMetadata.ts";
import { goSourceType } from "../src/semantics/GoTypes.ts";

const int = { name: "int", kind: GoKind.Int, size: 8 };
const bool = { name: "bool", kind: GoKind.Bool, size: 1 };
const input = { name: "<-chan int", kind: GoKind.Chan, size: 8, element: int };
const output = { ...input, name: "chan<- int" };
const map = {
  name: "map[int]int",
  kind: GoKind.Map,
  size: 8,
  element: int,
  key: int,
  runtimeAddress: 0x1234,
};
for (const t of [input, output, map]) {
  if (
    goSourceType(t.name) !== t.name || goSlots(t)?.length !== 1 ||
    goSlots({ ...t, size: 4 })
  ) throw new Error(t.name);
}
function detect(
  name: string,
  types: GoType[],
  results: GoType[],
  before: string[],
  after: string[],
  abi?: "abi0",
) {
  const ops = [
    "str x30, [sp, -0x30]!",
    "stur x29, [sp, -8]",
    "sub x29, sp, 8",
    ...before,
    "bl 0x2000",
    ...after,
    "ldur x29, [sp, -8]",
    "ldr x30, [sp], 0x30",
    "ret",
  ].map((opcode, i) => ({
    addr: 0x1000 + i * 4,
    opcode,
    jump: opcode.startsWith("bl ") ? 0x2000 : undefined,
  }));
  return identifyGoBuiltin(
    { blocks: [{ addr: 0x1000, succs: [], ops }] },
    0x1000,
    {
      name: "main.other",
      parameters: types.map((type, i) => ({ name: "p" + i, type })),
      results,
    },
    (addr) => ({ addr, name, abi }),
  );
}
const slot = ["add x1, sp, 0x20"];
const pair = ["ldr x2, [sp, 0x20]", "mov x1, x0", "mov x0, x2"];
const send = ["str x1, [sp, 0x20]", ...slot];
if (
  detect("runtime.chanrecv2", [input], [int, bool], slot, pair) !== "receive" ||
  detect("runtime.chansend1", [output, int], [], send, []) !== "send"
) throw new Error("channel operations");
if (
  detect("runtime.chanrecv2", [output], [int, bool], slot, pair) ||
  detect("runtime.chanrecv2", [input], [int, bool], slot, [
    "ldr x2, [sp, 0x18]",
    ...pair.slice(1),
  ]) ||
  detect("runtime.chanrecv2", [input], [int, bool], slot, pair.slice(1)) ||
  detect("runtime.chanrecv2", [input], [int, int], slot, pair) ||
  detect("runtime.chansend1", [input, int], [], send, []) ||
  detect("runtime.chansend1", [output, int], [], send, ["str x0, [x2]"]) ||
  detect("runtime.chansend1", [output, int], [], send, [], "abi0") ||
  detect("other.chansend1", [output, int], [], send, []) ||
  detect("runtime.closechan", [input], [], [], [])
) throw new Error("unproven channel operation");
const setup = [
  "mov x2, x1",
  "mov x1, x0",
  "adrp x0, 0x1000",
  "add x0, x0, 0x234",
];
const lookup = (t: GoType, setupOps = setup) =>
  detect("runtime.mapaccess2_fast64", [t, int], [int, bool], setupOps, [
    "ldr x0, [x0]",
  ]);
if (
  lookup(map) !== "lookup" || lookup({ ...map, runtimeAddress: 0x1235 }) ||
  lookup({ ...map, key: bool }) || lookup(map, setup.slice(1))
) throw new Error("map handle, key and descriptor must all agree");
const key = { name: "string", kind: GoKind.String, size: 16 };
const named = { ...map, name: "map[string]int", key };
const prepare = ["str x1, [sp, 0x40]", "mov x3, x2", ...setup];
const erase = (ops: string[], variant = "faststr") =>
  detect("runtime.mapdelete_" + variant, [named, key], [], ops, []);
if (
  erase(prepare) !== "delete" || erase(prepare, "fast64") ||
  erase(prepare.with(0, "str x1, [sp, 0x20]")) ||
  erase(prepare.with(1, "mov x3, x1")) || erase(setup)
) throw new Error("a string key needs both words and its own home slot");
function tryReceive(flag: string, offset: string, selected: number) {
  const block = (addr: number, codes: string[]) => ({
    addr,
    succs: [] as number[],
    ops: codes.map((opcode, i) => ({
      addr: addr + 4 * i,
      opcode,
      jump: opcode.startsWith("bl ") ? 0x2000 : undefined,
    })),
  });
  const restore = ["ldur x29, [sp, -8]", "ldr x30, [sp], 0x30", "ret"];
  const head = block(0x1000, [
    "str x30, [sp, -0x30]!",
    "stur x29, [sp, -8]",
    "sub x29, sp, 8",
    "mov x1, x0",
    "add x0, sp, 0x20",
    "bl 0x2000",
    `tbz ${flag}, 0, 0x1030`,
  ]);
  return identifyGoBuiltin(
    {
      blocks: [
        { ...head, jump: 0x1030, fail: 0x101c, succs: [0x1030, 0x101c] },
        block(0x101c, [
          `ldr x0, [sp, ${offset}]`,
          `orr x2, xzr, ${selected}`,
          ...restore,
        ]),
        block(0x1030, [
          "mov x0, xzr",
          "mov x1, xzr",
          "mov x2, xzr",
          ...restore,
        ]),
      ],
    },
    0x1000,
    {
      name: "main.read",
      parameters: [{ name: "ch", type: input }],
      results: [int, bool, bool],
    },
    (addr) => ({ addr, name: "runtime.selectnbrecv" }),
  );
}
if (
  tryReceive("w0", "0x20", 1) !== "tryReceive" ||
  tryReceive("w1", "0x20", 1) || tryReceive("w0", "0x18", 1) ||
  tryReceive("w0", "0x20", 0)
) throw new Error("selection, payload and channel status must be distinct");
console.log(
  "PASS Go channel direction, payload slots, map descriptors and runtime identity",
);

const update = ["ldr x4, [x0]", "add x4, x4, 1", "str x4, [x0]"];
const save = [prepare[0], "str x3, [sp, 0x50]", ...prepare.slice(1)];
const put = ["ldr x4, [sp, 0x50]", "str x4, [x0]"];
const assign = (tail: string[], ops = save) =>
  detect("runtime.mapassign_faststr", [named, key, int], [], ops, tail);
if (
  assign(put) !== "mapSet" || assign(["ldr x4, [sp, 0x48]", put[1]]) ||
  assign([put[0], "str x4, [x1]"]) || assign(put, prepare) ||
  assign([...put, "str x4, [x2]"]) ||
  detect("runtime.mapassign_faststr", [named, key], [], prepare, update) !==
    "mapIncrement" ||
  detect("runtime.mapassign_faststr", [named, key], [], prepare, [
    update[0],
    "add x5, x4, 1",
    update[2],
  ]) ||
  detect("runtime.mapassign_faststr", [named, key, bool], [], save, put)
) throw Error("map update requires the same value slot and returned pointer");

for (const set of [true, false]) {
  const ops = [
    "push rbp",
    "mov rbp, rsp",
    "sub rsp, 0x18",
    ...set ? ["mov qword [rsp + 0x38], rcx"] : [],
    "mov rcx, rbx",
    "mov rbx, rax",
    "lea rax, [rip + 0x1234]",
    "call 0x2000",
    ...set
      ? ["mov rdx, qword [rsp + 0x38]", "mov qword [rax], rdx"]
      : ["inc qword [rax]"],
    "add rsp, 0x18",
    "pop rbp",
    "ret",
  ].map((opcode, i) => ({
    addr: 0x1000 + i,
    opcode,
    jump: opcode.startsWith("call") ? 0x2000 : undefined,
    ptr: opcode.startsWith("lea") ? map.runtimeAddress : undefined,
  }));
  const op = identifyGoBuiltin(
    { blocks: [{ addr: 0x1000, succs: [], ops }] },
    0x1000,
    {
      name: "main.set",
      parameters: (set ? [map, int, int] : [map, int]).map((type, i) => ({
        name: "v" + i,
        type,
      })),
      results: [],
    },
    (addr) => ({ addr, name: "runtime.mapassign_fast64" }),
  );
  if (op !== (set ? "mapSet" : "mapIncrement")) throw Error("amd64 map update");
}

// ARM64 string range. The entry jumps directly to the test for an empty slice.
function countWords(change = "", lookup = true) {
  const descriptor = ["adrp x0, 0x1000", "add x0, x0, 0x234"];
  function block(addr: number, texts: string[], jump?: number, fail?: number) {
    const ops = texts.map((opcode, i) => ({
      addr: addr + 4 * i,
      opcode,
      jump: opcode.startsWith("bl ")
        ? Number(opcode.slice(3))
        : opcode.startsWith("b")
        ? jump
        : undefined,
    }));
    return {
      addr,
      ops,
      jump,
      fail,
      succs: [jump, fail].filter((x): x is number => x !== undefined),
    };
  }
  const start = block(16, [
    "str x30, [sp, -0x40]!",
    "stur x29, [sp, -8]",
    "sub x29, sp, 8",
    "str x1, [sp, 0x50]",
    "str x0, [sp, 0x48]",
    ...lookup ? ["str x5, [sp, 0x70]", "str x4, [sp, 0x68]"] : [],
    "b 0xa0",
  ], 160);
  const loop = block(64, [
    "str x2, [sp, 0x28]",
    "str x1, [sp, 0x30]",
    "ldp x2, x3, [x1]",
    "mov x1, x0",
    ...descriptor,
    "bl 0x2000",
    ...update,
    "ldr x4, [sp, 0x30]",
    "add x1, x4, 0x10",
    "ldr x4, [sp, 0x28]",
    "sub x2, x4, 1",
    "ldr x0, [sp, 0x48]",
    ...lookup ? ["ldr x4, [sp, 0x68]", "ldr x5, [sp, 0x70]"] : [],
  ], 160);
  const test = block(160, ["cmp x2, 0", "b.gt 0x40"], 64, 168);
  const end = block(168, [
    ...lookup
      ? [
        "mov x1, x0",
        "mov x2, x4",
        "mov x3, x5",
        ...descriptor,
        "bl 0x3000",
        "ldr x0, [x0]",
      ]
      : [],
    "ldur x29, [sp, -8]",
    "ldr x30, [sp], 0x40",
    "ret",
  ]);
  if (change === "side effect") {
    loop.ops.splice(7, 0, { addr: 0, opcode: "str x0, [x1]", jump: undefined });
  }
  if (change === "stride") loop.ops[11].opcode = "add x1, x4, 8";
  if (change === "descriptor") end.ops[4].opcode = "add x0, x0, 0x238";
  if (change === "spill") loop.ops[15].opcode = "ldr x4, [sp, 0x70]";
  if (change === "edge") test.fail = 64;
  if (change === "call") loop.ops[6].jump = 0x3000;
  const slice = {
    name: "[]string",
    kind: GoKind.Slice,
    size: 24,
    element: key,
  };
  const types = lookup ? [named, slice, key] : [named, slice];
  return identifyGoBuiltin(
    { blocks: [start, loop, test, end] },
    16,
    {
      name: "main.other",
      parameters: types.map((type, i) => ({ name: "p" + i, type })),
      results: lookup ? [int, bool] : [],
    },
    (addr) => ({
      addr,
      name: addr === 0x2000
        ? "runtime.mapassign_faststr"
        : "runtime.mapaccess2_faststr",
    }),
  );
}
if (
  countWords() !== "mapRangeIncrement" ||
  countWords("", false) !== "mapRangeIncrement"
) throw Error("missing map range");
for (
  const change of [
    "side effect",
    "stride",
    "descriptor",
    "spill",
    "edge",
    "call",
  ]
) if (countWords(change)) throw Error("unsafe range " + change);

const byte = {
  name: "uint8",
  kind: GoKind.Uint8,
  size: 1,
  runtimeAddress: 0x1234,
};
const slice = { name: "[]uint8", kind: GoKind.Slice, size: 24, element: byte };
const allocation = [
  "str x0, [sp, 0x38]",
  "mov x1, x0",
  "mov x2, x1",
  "adrp x0, 0x1000",
  "add x0, x0, 0x234",
];
const reload = ["ldr x1, [sp, 0x38]", "mov x2, x1"];
if (
  detect("runtime.makeslice", [int], [slice], allocation, reload) !== "make" ||
  detect("runtime.makeslice", [int], [slice], allocation, reload.slice(1)) ||
  detect("runtime.makeslice", [int], [slice], [
    ...allocation.slice(0, -1),
    "add x0, x0, 1",
  ], reload)
) throw new Error("slice allocation");
const block = (addr: number, succs: number[], text: string[]) => ({
  addr,
  succs,
  jump: succs[0],
  fail: succs[1],
  ops: text.map((opcode, i) => ({
    addr: addr + i * 4,
    opcode,
    jump: opcode.startsWith("bl ") ? 0x2000 : undefined,
  })),
});
function cut(branch: string, limit?: string) {
  return identifyGoBuiltin(
    {
      blocks: [
        block(0x100, [0x200, 0x300], [
          "str x30, [sp, -0x10]!",
          "stur x29, [sp, -8]",
          "sub x29, sp, 8",
          "str x0, [sp, 0x18]",
          limit ? "cmp x2, x5" : "cmp x2, x3",
          branch + " 0x200",
        ]),
        block(0x200, [], ["bl 0x2000"]),
        ...(limit
          ? [
            block(0x300, [0x400, 0x500], ["cmp x5, x4", "b.lo 0x400"]),
            block(0x400, [], ["bl 0x2000"]),
            block(0x500, [0x600, 0x700], ["cmp x4, x3", "b.lo 0x600"]),
            block(0x600, [], ["bl 0x2000"]),
          ]
          : []),
        block(limit ? 0x700 : 0x300, [], [
          ...(limit
            ? [
              "sub x6, x3, x5",
              "sub x1, x4, x3",
              limit,
              "and x3, x3, x6, asr 63",
              "add x0, x0, x3",
            ]
            : ["mov x1, x3"]),
          "ldur x29, [sp, -8]",
          "ldr x30, [sp], 0x10",
          "ret",
        ]),
      ],
    },
    0x100,
    {
      name: "main.Cut",
      parameters: [
        { name: "a", type: slice },
        ...(limit ? ["i", "j", "k"] : ["n"]).map((name) => ({
          name,
          type: int,
        })),
      ],
      results: [slice],
    },
    (addr) => ({ addr, name: "runtime.panicBounds" }),
  );
}
if (
  cut("b.lo", "sub x2, x5, x3") !== "__go_reslice" ||
  cut("b.lo", "sub x2, x2, x3")
) throw Error("three-index capacity");
if (cut("b.lo") !== "__go_reslice" || cut("b.lt")) {
  throw new Error("unsigned slice capacity check");
}
function push(store: string, wide = false) {
  const element = wide ? { ...int, runtimeAddress: byte.runtimeAddress } : byte;
  const input = wide ? { ...slice, name: "[]int", element } : slice;
  return identifyGoBuiltin(
    {
      blocks: [
        block(0x100, [0x200, 0x300], [
          "str x30, [sp, -0x60]!",
          "stur x29, [sp, -8]",
          "sub x29, sp, 8",
          "str x0, [sp, 0x68]",
          "add x1, x1, 1",
          "cmp x2, x1",
          "b.hs 0x200",
        ]),
        block(0x300, [0x200], [
          wide ? "str x3, [sp, 0x80]" : "strb w3, [sp, 0x80]",
          "orr x3, xzr, 1",
          "adrp x4, 0x1000",
          "add x4, x4, 0x234",
          "bl 0x2000",
          wide ? "ldr x3, [sp, 0x80]" : "ldrb w3, [sp, 0x80]",
        ]),
        block(0x200, [], [
          "sub x4, x1, 1",
          store,
          "ldur x29, [sp, -8]",
          "ldr x30, [sp], 0x60",
          "ret",
        ]),
      ],
    },
    0x100,
    {
      name: "main.Push",
      parameters: [{ name: "a", type: input }, { name: "x", type: element }],
      results: [input],
    },
    (addr) => ({ addr, name: "runtime.growslice" }),
  );
}
if (
  push("str x3, [x0, x4, lsl 3]", true) !== "append" ||
  push("str x3, [x0, x4]", true) || push("strb w3, [x0, x4]") !== "append" ||
  push("strb w3, [x0, x1]")
) {
  throw new Error("append index");
}

const spare = [
  "str x1, [sp, 0x40]",
  allocation[0],
  "mov x2, x1",
  "mov x1, x0",
  ...allocation.slice(-2),
];
const capacity = "ldr x2, [sp, 0x40]";
if (
  detect("runtime.makeslice", [int, int], [slice], spare, [
      capacity,
      reload[0],
    ]) !== "make" ||
  detect("runtime.makeslice", [int, int], [slice], spare, reload) ||
  detect("runtime.makeslice", [int, int], [slice], spare, [
    capacity,
    reload[0],
    "mov x0, x1",
  ])
) throw Error("preserve all three result words across allocation");
