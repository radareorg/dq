import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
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

const ppc = new DisassemblyParser(ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [
    { name: "ctr", size: 32, offset: 0 },
    { name: "xer", size: 32, offset: 32 },
    ...["v0", "v1", "v2"].map((name, i) => ({
      name,
      size: 128,
      offset: 128 + i * 128,
    })),
  ],
}));
const vectors = [reg("v0"), reg("v1"), reg("v2")];
function vectorOp(mnemonic: string, operands = vectors) {
  return ppc.parseOp({
    addr: 0,
    size: 4,
    opcode: mnemonic + " " + operands.map((o) => o.value).join(", "),
    opex: { operands },
  }).packed;
}
for (
  const [m, operation] of Object.entries({
    vadduwm: "add",
    vsubuwm: "subtract",
    vand: "and",
    vandc: "andNot",
    vor: "or",
    vxor: "xor",
    vcmpequw: "equal",
    vcmpgtuw: "greaterUnsigned",
    vcmpgtsw: "greaterSigned",
  })
) {
  const op = vectorOp(m);
  if (
    op?.kind !== "binary" || op.operation !== operation || op.words !== 4 ||
    op.dst !== "v0" ||
    op.left.kind !== "register" || op.left.name !== "v1" ||
    op.right.kind !== "register" || op.right.name !== "v2"
  ) throw Error("bad AltiVec operands for " + m);
}
if (
  vectorOp("vmr", vectors.slice(0, 2))?.kind !== "copy" ||
  vectorOp("vcmpequw.") || vectorOp("vcmpgtuw.") || vectorOp("vaddfp") ||
  vectorOp("vor", vectors.slice(0, 2)) ||
  vectorOp("vadduwm", [...vectors.slice(0, 2), reg("v32")]) ||
  vectorOp("vxor", [a, b, b])
) throw Error("AltiVec operand or side-effect guard");
