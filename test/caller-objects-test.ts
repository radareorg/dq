import { statArgument } from "../src/analysis/CallerObjects.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import type {
  DecodedOperand,
  FunctionCFG,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
const arch = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "r13", size: 64, offset: 0 },
    { name: "r13d", parent: "r13", size: 32, offset: 0 },
    { name: "rsi", size: 64, offset: 64 },
    { name: "rcx", size: 64, offset: 128 },
  ],
  alias_info: [],
});
const reg = (value: string): DecodedOperand => ({
  type: "reg",
  size: 8,
  value,
});
function move(addr: number, dst: string, src: string): InstructionInfo {
  return {
    addr,
    type: "mov",
    opcode: "mov",
    opex: { operands: [reg(dst), reg(src)] },
  };
}
for (
  const mode of [
    "saved",
    "missing",
    "partial",
    "copied",
    "changed",
    "unknown",
    "indirect",
    "loop",
    "wrong import",
  ]
) {
  const cfg: FunctionCFG = {
    blocks: [
      {
        addr: 1,
        ops: [
          {
            addr: 1,
            type: "lea",
            opcode: "lea",
            opex: {
              operands: [reg("r13"), { type: "mem", base: "rsp", disp: 64 }],
            },
          },
          move(2, "rsi", mode === "copied" ? "rbp" : "r13"),
          ...(mode === "changed" ? [move(3, "r13", "rax")] : []),
          { addr: 4, type: "call", opcode: "call", jump: 100 },
        ],
        succs: [5, 9],
      },
      {
        addr: 5,
        ops: [
          mode === "partial"
            ? move(5, "r13d", "eax")
            : mode === "unknown"
            ? { addr: 5, type: "null" }
            : {
              addr: 5,
              type: "call",
              opcode: "call",
              jump: mode === "indirect" ? undefined : 256,
            },
        ],
        succs: mode === "loop" ? [5, 9] : [9],
      },
      {
        addr: 9,
        ops: [move(9, "rcx", "r13"), {
          addr: 10,
          opcode: "call",
          type: "call",
          jump: 88,
        }],
        succs: [],
      },
    ],
  };
  if (mode === "missing") cfg.blocks.push({ addr: 20, succs: [5], ops: [] });
  const result = statArgument(
    cfg,
    10,
    "rcx",
    arch,
    (n) => n === 100 && mode !== "wrong import",
  );
  if (result !== (mode === "saved")) throw Error(mode);
}
