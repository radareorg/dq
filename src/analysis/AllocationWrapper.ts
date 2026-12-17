import type { InstructionInfo } from "../r2/RadareInterface.ts";

export const allocationSignature = {
  ret: "void *",
  args: [{ name: "size", type: "size_t" }],
};

// Prove void *(size_t) from the whole AArch64 wrapper. The caller may
// have no prototype and local static symbols need not have unique names.
export function isAllocationWrapper(
  ops: readonly InstructionInfo[],
  nameAt: (addr: number) => string | null,
): boolean {
  if (ops.some((op, i) => i && op.addr !== ops[i - 1].addr + 4)) return false;
  const text = ops.map((op) =>
    (op.opcode ?? "").replace(/#/g, "")
      .replace(/0x[0-9a-f]+/gi, (n) => String(Number(n))).replace(/\s+/g, "")
  );
  const target = (i: number, branch: string, allocator: string) => {
    const addr = ops[i]?.jump;
    return addr !== undefined && text[i] === branch + addr &&
      nameAt(addr) === "sym.imp." + allocator;
  };
  if (text.length === 3) {
    return text[0] === "movx1,x0" && text[1] === "movx0,1" &&
      target(2, "b", "calloc");
  }
  if (text.length !== 9 && text.length !== 10) return false;
  const save = text[1].match(/^stpx29,x30,\[sp,(\d+)\]$/);
  const slot = text[3].match(/^strx0,\[sp,(\d+)\]$/);
  const frame = text[0].match(/^subsp,sp,(\d+)$/);
  if (
    !frame || !save || !slot ||
    Number(frame[1]) % 16 || Number(save[1]) + 16 > Number(frame[1]) ||
    Number(slot[1]) + 8 > Number(save[1]) || text[2] !== "addx29,sp," + save[1]
  ) return false;
  const end = text.length - 3;
  if (
    text[end] !== "ldpx29,x30,[sp," + save[1] + "]" ||
    text[end + 1] !== "addsp,sp," + frame[1] || text[end + 2] !== "ret"
  ) return false;
  if (end === 6) {
    return text[4] === "ldrx0,[sp," + slot[1] + "]" &&
      target(5, "bl", "malloc");
  }
  return text[4] === "ldrx1,[sp," + slot[1] + "]" && text[5] === "movx0,1" &&
    target(6, "bl", "calloc");
}
