import { installsSignalHandler } from "../src/semantics/SignalHandler.ts";
import type {
  AnalyzedBlockInfo,
  DecodedOperand,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

const reg = (value: string): DecodedOperand => ({
  type: "reg",
  size: 8,
  value,
});
const mem = (disp: number, size = 8, base = "rsp"): DecodedOperand => ({
  type: "mem",
  base,
  disp,
  size,
});
const imm = (value: number): DecodedOperand => ({ type: "imm", value });
const op = (type: string, ...operands: DecodedOperand[]): InstructionInfo => ({
  addr: 0,
  mnemonic: type,
  type,
  opex: { operands },
});
const address = (name: string) => ({
  ...op("lea", reg(name), mem(10, 8, "rip")),
  ptr: 123,
});
const install = { ...op("call"), jump: 321 };
const block = (
  addr: number,
  ops: InstructionInfo[],
  ...succs: number[]
): AnalyzedBlockInfo => ({ addr, ops, succs });
const signal = [block(1, [address("rsi"), install])];
if (
  !installsSignalHandler(signal, 123, 321, false) ||
  installsSignalHandler(signal, 123, 321, true)
) throw Error("signal vs sigaction");
for (
  const mode of [
    "normal",
    "conditional",
    "extended",
    "unknown",
    "overlap",
    "killed",
    "alias",
    "other",
    "wrong object",
    "wrong import",
    "passed",
  ]
) {
  const store = op("mov", mem(136, 4), imm(mode === "extended" ? 4 : 0));
  const start = [op("mov", reg("r12"), reg("rsp")), address("r15")];
  if (mode !== "unknown") start.push(store);
  if (mode === "killed") start.push(op("xor", reg("r15"), reg("r15")));
  if (mode === "alias") start.push(op("mov", mem(0, 8, "rcx"), imm(1)));
  if (mode === "passed") start.push(op("mov", reg("rdi"), reg("rsp")));
  const use = [
    op("mov", reg("rsi"), reg(mode === "wrong object" ? "r14" : "r12")),
    op(mode === "conditional" ? "cmov" : "mov", reg("rax"), reg("r15")),
    op("mov", mem(0), reg("rax")),
  ];
  if (mode === "overlap") use.push(op("mov", mem(135, 4), imm(0)));
  const cfg = [
    block(1, start, 2),
    block(2, [{ ...op("call"), jump: 44 }], 2, 3),
    block(3, [...use, install]),
  ];
  const result = installsSignalHandler(
    cfg,
    mode === "other" ? 124 : 123,
    mode === "wrong import" ? 322 : 321,
    true,
  );
  if (result !== (mode === "normal" || mode === "conditional")) {
    throw Error(mode);
  }
}
const split = [
  block(1, [op("mov", reg("rsi"), reg("rsp"))], 2, 3),
  block(2, [op("mov", mem(136, 4), imm(0))], 4),
  block(3, [address("rax"), op("mov", mem(0), reg("rax"))], 4),
  block(4, [install]),
];
if (installsSignalHandler(split, 123, 321, true)) {
  throw Error("unrelated paths");
}
