import { isAllocationWrapper } from "../src/analysis/AllocationWrapper.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Logger } from "../src/utils/Logger.ts";
import type {
  FunctionConvention,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

Logger.setLevel("error");
const arm = new ArchModel();
arm.applyCallingConvention(["x0", "x1"], "x0");
function wrapper(
  ops: InstructionInfo[],
  arch: ArchModel,
  name = "sym.imp.calloc",
  size?: number,
  input?: FunctionConvention,
  output?: FunctionConvention,
) {
  return isAllocationWrapper(
    {
      getOpsAt: (_addr, count) => ops.slice(0, count),
      getNameAt: (addr) => addr === 0x4000 ? name : null,
      getCallConventionRegs: (addr) => addr === 0x1000 ? input : output,
    },
    arch,
    0x1000,
    size,
  );
}
const frame = [
  "sub sp, sp, 0x20",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "str x0, [sp, 8]",
];
const restore = ["ldp x29, x30, [sp, 0x10]", "add sp, sp, 0x20", "ret"];
const body = [
  ...frame,
  "ldr x1, [sp, 8]",
  "mov x0, 1",
  "bl 0x4000",
  ...restore,
];
function check(ops: string[], name: string, expected: boolean) {
  const result = wrapper(
    ops.map((opcode, i) => ({
      addr: 0x1000 + i * 4,
      size: 4,
      opcode,
      jump: opcode.startsWith("b") ? 0x4000 : undefined,
    })),
    arm,
    name,
    ops.length * 4,
  );
  if (result !== expected) {
    throw Error("wrong allocation proof for " + name + " " + ops.join(", "));
  }
}
check(body, "sym.imp.calloc", true);
check(body, "sym.imp.realloc", false);
check(body, "sym.calloc", false);
check(
  [...frame, "ldr x0, [sp, 8]", "bl 0x4000", ...restore],
  "sym.imp.malloc",
  true,
);
check(["mov x1, x0", "mov x0, 1", "b 0x4000"], "sym.imp.calloc", true);
check(["mov x1, x0", "mov x0, #1", "b 0x4000"], "sym.imp.calloc", true);
check(["mov x1, x0", "mov x0, 1", "b 0x4000"], "sym.calloc", false);
for (
  const [at, value] of [
    [4, "ldr x1, [sp, 0]"],
    [5, "mov x0, 0"],
    [7, "mov x0, 0"],
    [8, "add sp, sp, 0x40"],
    [9, "br x9"],
  ] as const
) {
  const altered = [...body];
  altered[at] = value;
  check(altered, "sym.imp.calloc", false);
}
check(
  [
    ...frame.slice(0, 3),
    "str x0, [sp, 12]",
    "ldr x1, [sp, 12]",
    ...body.slice(5),
  ],
  "sym.imp.calloc",
  false,
);

const renamed = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "SP", reg: "stack" },
    { role_str: "BP", reg: "frame" },
    { role_str: "LR", reg: "link" },
    { role_str: "PC", reg: "next" },
    { role_str: "A0", reg: "count" },
    { role_str: "A1", reg: "bytes" },
    { role_str: "R0", reg: "result" },
  ],
  reg_info: [
    "stack",
    "count",
    "bytes",
    "result",
    "input",
    "low",
    "frame",
    "link",
    "next",
  ].map(
    (name, i) => ({
      name,
      size: name === "low" ? 16 : 32,
      offset: [0, 32, 64, 96, 128, 64, 160, 192, 224][i],
      type_str: "gpr",
    }),
  ),
});

// Keep the frame proof independent of display text and instruction size.
function spilled(): InstructionInfo[] {
  const steps = [
    "16,stack,-,stack,=",
    "frame,8,stack,+,=[4],link,12,stack,+,=[4]",
    "8,stack,+,frame,=",
    "count,4,stack,+,=[4]",
    "4,stack,+,[4],bytes,=",
    "1,count,=",
    "next,link,:=,0x4000,next,:=",
    "12,stack,+,[4],link,=,8,stack,+,[4],frame,=",
    "16,stack,+,stack,=",
    "link,next,:=",
  ];
  return steps.map((esil, i) => ({
    addr: 0x1000 + 2 * i,
    size: 2,
    esil,
    ...(i === 6
      ? {
        type: "call",
        jump: 0x4000,
        fail: 0x100e,
        opex: { operands: [{ type: "imm", value: 0x4000 }] },
      }
      : i === 9
      ? { type: "ret" }
      : {}),
  }));
}
if (!wrapper(spilled(), renamed)) throw Error("renamed frame");
for (
  const [i, esil] of [
    [0, "8,stack,-,stack,="],
    [1, "frame,8,stack,+,=[4],link,8,stack,+,=[4]"],
    [2, "4,stack,+,frame,="],
    [3, "count,4,stack,+,=[2]"],
    [4, "4,stack,+,[2],bytes,="],
    [4, "4,stack,+,[4],bytes,=,0,stack,="],
    [4, "stack,bytes,+,[4],bytes,="],
    [6, "next,link,:=,0,count,=,0x4000,next,:="],
    [6, "next,link,:=,0x4040,next,:="],
    [7, "12,stack,+,[4],frame,=,8,stack,+,[4],link,="],
    [8, "16,stack,+,stack,=,0,result,="],
    [9, "result,next,:="],
  ] as const
) {
  const ops = spilled();
  ops[i].esil = esil;
  if (wrapper(ops, renamed)) throw Error("unsafe frame " + esil);
}
function tail(): InstructionInfo[] {
  return [
    { addr: 0x1000, size: 3, type: "mov", esil: "count,bytes,=" },
    { addr: 0x1003, size: 5, type: "mov", esil: "1,count,=" },
    {
      addr: 0x1008,
      size: 2,
      type: "jmp",
      jump: 0x4000,
      opex: { operands: [{ type: "imm", value: 0x4000 }] },
    },
  ];
}
const more = [...tail(), { addr: 0x100a, size: 2, opcode: "ret" }];
if (!wrapper(more, renamed) || !wrapper(more, renamed, undefined, 10)) {
  throw Error("the verified tail jump ends the bounded probe");
}
if (
  wrapper(more, renamed, undefined, 12) ||
  wrapper(tail(), renamed, undefined, 9)
) {
  throw Error("the analyzed extent must end at the jump");
}
for (
  const [i, patch] of [
    [0, { addr: 0xfff }],
    [1, { addr: 0x1004 }],
    [1, { size: 0 }],
    [0, { esil: "count,low,=" }],
    [0, { esil: "count,bytes,=,0,result,=" }],
    [0, { esil: "count,bytes,=,UNLIFTED!" }],
    [0, { esil: "input,bytes,=" }],
    [0, { type: "call" }],
    [1, { esil: "0,count,=" }],
    [1, { esil: "1,bytes,=" }],
    [2, { delay: 1 }],
    [2, { type: "cjmp" }],
    [2, { type: "rjmp" }],
    [2, { fail: 0x100a }],
    [2, { jump: 0x4100 }],
    [2, { opex: { operands: [{ type: "imm", value: 0x4200 }] } }],
  ] as const
) {
  const ops = tail();
  Object.assign(ops[i], patch);
  if (wrapper(ops, renamed)) {
    throw Error("unsafe tail " + JSON.stringify(patch));
  }
}
const input = { args: ["input"], ret: "result" };
const ops = tail();
ops[0].esil = "input,bytes,=";
if (!wrapper(ops, renamed, undefined, 10, input)) throw Error("wrapper ABI");
for (
  const output of [
    { args: [] },
    { args: ["count", "input"] },
    { args: ["count", "bytes"], ret: "bytes" },
  ]
) {
  if (wrapper(ops, renamed, undefined, 10, input, output)) {
    throw Error("incompatible allocator ABI");
  }
}

// x86-64 zero-extends the count write. The size copy must keep all 64 bits.
const x86 = [
  { addr: 0x1000, size: 3, opcode: "mov rsi, rdi" },
  { addr: 0x1003, size: 5, opcode: "mov edi, 1" },
  { addr: 0x1008, size: 2, opcode: "jmp 0x4000", jump: 0x4000 },
];
for (const mode of ["analyzed", "symbol", "declared", "partial"]) {
  let probes = 0;
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command === "afij @ 0x1000" && mode !== "symbol") {
          return JSON.stringify([{
            name: "sym.alloc",
            addr: 0x1000,
            size: 10,
            callconv: "sysv",
          }]);
        }
        if (command === "fdj @ 0x1000") return '{"name":"sym.alloc"}';
        if (command === "fdj @ 0x4000") return '{"name":"sym.imp.calloc"}';
        if (
          command.startsWith("afcrj @")
        ) return '{"ret":"rax","args":["rdi","rsi"]}';
        if (command === "tfj" && mode === "declared") {
          return '[{"name":"alloc","ret":"int","args":[]}]';
        }
        if (command.startsWith("aoj ")) {
          probes++;
          return JSON.stringify(
            mode === "partial"
              ? [{ ...x86[0], opcode: "mov esi, edi" }, ...x86.slice(1)]
              : x86,
          );
        }
        return "[]";
      },
    }),
  );
  const proved = !!client.getFunctionSummary(0x1000)?.allocationWrapper;
  if (proved !== (mode === "analyzed" || mode === "symbol")) throw Error(mode);
  if (proved && client.getCallableSignature("", 0x1000)?.return !== "void *") {
    throw Error("prototype");
  }
  client.getFunctionSummary(0x1000);
  if (probes !== 1) throw Error("probe count " + mode);
}
