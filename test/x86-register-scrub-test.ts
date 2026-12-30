import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
import { sysvScrub } from "../src/semantics/X86RegisterScrub.ts";

function exit(addr: number, preserveResult = false): BasicBlockInfo {
  const ops: InstructionInfo[] = [];
  const emit = (opcode: string, bytes?: string, type?: string) =>
    ops.push({ addr: addr + ops.length, opcode, bytes, type });
  emit("mov eax, edi");
  for (let i = 0; i < 8; i++) emit("fldz", "d9ee");
  for (let i = 0; i < 8; i++) emit("fstp st(0)", "ddd8");
  if (!preserveResult) emit("xor eax, eax");
  for (const r of ["edi", "esi", "edx", "ecx", "r8d", "r9d", "r10d", "r11d"]) {
    emit(`xor ${r}, ${r}`);
  }
  for (let i = 0; i < 16; i++) emit(`pxor xmm${i}, xmm${i}`);
  emit("ret", "c3", "ret");
  return { addr, ops, succs: [] };
}

const zeroed = exit(0);
const result = sysvScrub({ blocks: [zeroed] });
if (
  !result?.clearsResult ||
  result.body.blocks[0].ops.map((op) => op.opcode).join(";") !==
    "mov eax, edi;ret" ||
  zeroed.ops.length !== 43
) {
  throw new Error("expected the input read and an unmodified machine CFG");
}
if (sysvScrub({ blocks: [zeroed, exit(64, true)] })?.clearsResult !== false) {
  throw new Error("one live return must prevent void inference");
}
for (const index of [1, 16, 18, 41]) {
  const partial = exit(64);
  partial.ops[index] = { addr: 64 + index, opcode: "xor edx, esi" };
  if (sysvScrub({ blocks: [zeroed, partial] })) {
    throw new Error("accepted an incomplete bank or a real read");
  }
}
