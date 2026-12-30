import { discardedThroughAmd64Calls } from "../src/semantics/Amd64ResultUse.ts";
import type { InstructionInfo } from "../src/r2/RadareInterface.ts";
for (
  const mode of [
    "fixed",
    "partial",
    "variadic",
    "read",
    "unknown",
    "void",
    "branch",
    "repeat",
    "feedback",
    "cycle",
  ]
) {
  const call = (addr: number, jump: number): InstructionInfo => ({
    addr,
    size: 5,
    type: "call",
    opcode: "call",
    jump,
  });
  const read = (addr: number): InstructionInfo => ({
    addr,
    type: "mov",
    opcode: "mov",
    size: 3,
    opex: {
      operands: [{ type: "reg", value: "rbx", rw: 2 }, {
        type: "mem",
        base: "rax",
        rw: 1,
      }],
    },
  });
  const ops: InstructionInfo[] = [
    call(10, 100),
    { addr: 15, size: 2, type: "cjmp", opcode: "je", jump: 40 },
    call(17, ["feedback", "repeat"].includes(mode) ? 100 : 80),
    call(22, 80),
    mode === "branch" ? read(40) : call(40, 80),
    {
      addr: 80,
      size: 2,
      type: "jmp",
      opcode: "jmp",
      jump: mode === "cycle" ? 80 : 90,
    },
    mode === "partial"
      ? {
        addr: 90,
        type: "mov",
        opcode: "mov",
        size: 3,
        opex: { operands: [{ type: "reg", value: "al", rw: 2 }] },
      }
      : mode === "read"
      ? read(90)
      : call(90, 200),
    mode === "feedback"
      ? read(100)
      : { addr: 100, size: 1, type: "ret", opcode: "ret" },
  ];
  const ok = discardedThroughAmd64Calls(
    {
      getOpsAt: (addr, n) => ops.filter((o) => o.addr >= addr).slice(0, n),
      getFunctionAt: (addr) => ({
        callconv: "amd64",
        addr,
        size: 10,
        name: addr === 200 ? "sym.imp.fn" : "helper",
      }),
      getFunctionType: () =>
        mode === "unknown" ? null : {
          ret: mode === "void" ? "void" : "int",
          args: [{ name: mode === "variadic" ? "..." : "x" }],
        },
    },
    10,
    100,
  );
  if (ok !== ["fixed", "repeat"].includes(mode)) throw Error(mode);
}
