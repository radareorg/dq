// r2's JSON spells `tst x1, 0x2000000000000000` with a number that JSON.parse
// rounds (2305843009213694000). The decoded operand must keep the exact
// 64-bit value from the disassembly text, and a compare against it must
// render that value.
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { IRConstant } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const parser = new DisassemblyParser();
const op = (disasm: string, value: number) =>
  parser.parseOp({
    offset: 0x1000,
    size: 4,
    mnemonic: disasm.split(" ")[0],
    disasm,
    opcode: disasm,
    type: "and",
    opex: {
      operands: [{ type: "reg", value: "x1" }, { type: "imm", value }],
    },
  });

const tst = op("tst x1, 0x2000000000000000", JSON.parse("2305843009213693952"));
const exact = tst.operands[1] as IRConstant;
assert(
  "an unsafe JSON immediate is recovered exactly from the text",
  exact instanceof IRConstant && exact.value === 0x2000000000000000n,
);
const negative = op(
  "and x8, x1, 0x8000000000000001",
  JSON.parse("9223372036854775809"),
);
assert(
  "a value only representable as unsigned keeps its bits",
  BigInt.asUintN(64, BigInt((negative.operands[1] as IRConstant).value)) ===
    0x8000000000000001n,
);
const small = op("cmp x1, 0x10", 16);
assert(
  "safe immediates stay plain numbers",
  (small.operands[1] as IRConstant).value === 16,
);
console.log("exact-immediate: all assertions passed");
