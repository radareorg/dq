import { armPacked, x86Packed } from "../src/semantics/Packed.ts";
import type { DecodedOperand } from "../src/r2/RadareInterface.ts";

const reg = (value: string, vas?: string): DecodedOperand => ({
  type: "reg",
  value,
  vas,
});
const imm = (value: number) => ({ type: "imm", value });
const x = reg("xmm0"), y = reg("xmm1");
const a = reg("v0", "4s"), b = reg("v1", "4s");
for (
  const [sse, neon] of [
    ["paddd", "add"],
    ["psubd", "sub"],
    ["pcmpeqd", "cmeq"],
    ["pcmpgtd", "cmgt"],
  ]
) {
  const left = x86Packed(sse, [x, y], 0);
  const right = armPacked(neon, [a, a, b]);
  if (
    left?.kind !== "binary" || right?.kind !== "binary" ||
    left.operation !== right.operation || left.words !== right.words
  ) throw Error("different packed semantics for " + sse);
}
const andNot = x86Packed("pandn", [x, y], 0);
if (
  andNot?.kind !== "binary" || andNot.operation !== "andNot" ||
  andNot.right.kind !== "register" || andNot.right.name !== "xmm0"
) throw Error("reversed complement");
const reorder = x86Packed("pshufd", [x, x, imm(0x1b)], 0);
if (reorder?.kind !== "permute" || reorder.indices.join() !== "3,2,1,0") {
  throw Error("incorrect lane order");
}
const short = reg("v1", "8b");
const partial = armPacked("eor", [short, short, reg("v2", "8b")]);
if (partial?.kind !== "binary" || partial.words !== 2) {
  throw Error("lost upper lane clearing");
}
if (
  armPacked("add", [a, b, short]) ||
  armPacked("dup", [a, { ...b, vector_index: 1 }]) ||
  armPacked("add", [a, b, { ...b, shift: { type: "lsl", value: 1 } }]) ||
  x86Packed("paddd", [x, reg("ymm1")], 0) ||
  x86Packed(
    "movdqa",
    [x, { type: "mem", base: "rip", size: 16, index: "rax" }],
    0,
  ) ||
  x86Packed("pshufd", [x, y, imm(256)], 0)
) throw Error("accepted incomplete or mismatched lane evidence");
