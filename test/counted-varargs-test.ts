import { countedStackVarargs } from "../src/semantics/CountedVarargs.ts";
const body = [
  [
    "sub sp, sp, 0x10",
    "mov w0, 0",
    "add x11, sp, 16",
    "str x11, [sp, 8]",
    "mov w8, 4",
  ],
  [
    "ldr x9, [sp, 8]",
    "add x10, x9, 8",
    "str x10, [sp, 8]",
    "ldr w9, [x9]",
    "add w0, w9, w0",
    "subs w8, w8, 1",
    "b.ne 0x114",
  ],
  ["add sp, sp, 16", "ret"],
];
function check(expected?: number, from = "", to = "", target = 0x114) {
  let addr = 0x100;
  const blocks = body.map((words) => ({
    addr,
    succs: [],
    ops: words.map((opcode) => {
      const op = {
        addr,
        opcode: opcode === from ? to : opcode,
        jump: opcode.startsWith("b.") ? target : undefined,
      };
      addr += 4;
      return op;
    }),
  }));
  if (countedStackVarargs({ blocks }) !== expected) {
    throw Error("unexpected count for " + (from || target));
  }
}
check(4);
check(undefined, "add x11, sp, 16", "add x11, sp, 32");
check(undefined, "str x10, [sp, 8]", "str x10, [sp, 0]");
check(undefined, "add x10, x9, 8", "add x10, x9, 4");
check(undefined, "subs w8, w8, 1", "subs w9, w9, 1");
check(undefined, "", "", 0x118);
