// test/disassembly-parser-structured-test.ts
// Focused tests for radare2 opex-backed operand parsing.

import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { IRConstant, IRMemoryRef, IROpcode, IRRegister } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

const parser = new DisassemblyParser();

const csel = parser.parseOp({
  addr: 0x1000,
  size: 4,
  disasm: "csel x0, x9, x8, gt",
  mnemonic: "csel",
  type: "cmov",
  cond: "gt",
  opex: {
    operands: [
      { type: "reg", value: "x0" },
      { type: "reg", value: "x9" },
      { type: "reg", value: "x8" },
    ],
    cc: "gt",
  },
});

assert("csel maps to conditional move", csel.opcode === IROpcode.Cmov);
assert(
  "csel condition comes from structured metadata",
  (csel as any).condCode === "gt",
);
assert(
  "csel destination is a structured register",
  csel.operands[0] instanceof IRRegister,
);
assert(
  "csel keeps display operands for call/name fallback",
  Array.isArray((csel as any).displayOperands),
);

const cmp = parser.parseOp({
  addr: 0x1004,
  size: 4,
  disasm: "cmp w0, 2",
  mnemonic: "cmp",
  type: "cmp",
  opex: {
    operands: [
      { type: "reg", value: "w0" },
      { type: "imm", value: 2 },
    ],
  },
});

assert("cmp maps to compare", cmp.opcode === IROpcode.Cmp);
assert("cmp immediate is structured", cmp.operands[1] instanceof IRConstant);
assert(
  "cmp immediate value is preserved",
  (cmp.operands[1] as IRConstant).value === 2,
);

const cbnz = parser.parseOp({
  addr: 0x1008,
  size: 4,
  disasm: "cbnz w0, 0x1010",
  mnemonic: "cbnz",
  cond: "al",
  jump: 0x1010,
  fail: 0x100c,
});

assert("cbnz maps to conditional jump", cbnz.opcode === IROpcode.CJmp);
assert("cbnz condition is preserved", (cbnz as any).condCode === "cbnz");
assert(
  "cbnz register operand is parsed",
  cbnz.operands[0] instanceof IRRegister &&
    (cbnz.operands[0] as IRRegister).name === "w0",
);
assert(
  "cbnz explicit target is preserved",
  (cbnz as any).jump === 0x1010 && (cbnz as any).fail === 0x100c,
);

const store = parser.parseOp({
  addr: 0x1010,
  size: 4,
  disasm: "str x8, [sp]",
  mnemonic: "str",
  type: "store",
  opex: {
    operands: [
      { type: "reg", value: "x8" },
      { type: "mem", base: "sp", disp: 0, ptrsize: 8 },
    ],
  },
});

assert("store op type is preserved", (store as any).opType === "store");
assert(
  "store memory operand is structured",
  store.operands[1] instanceof IRMemoryRef,
);
assert(
  "store memory base is sp",
  (store.operands[1] as IRMemoryRef).base?.name === "sp",
);
