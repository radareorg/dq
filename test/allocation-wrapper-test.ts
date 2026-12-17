import { isAllocationWrapper } from "../src/analysis/AllocationWrapper.ts";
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
  const result = isAllocationWrapper(
    ops.map((opcode, i) => ({
      addr: 0x1000 + i * 4,
      opcode,
      jump: opcode.startsWith("b") ? 0x4000 : undefined,
    })),
    (addr) => addr === 0x4000 ? name : null,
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
