// test/disassembly-parser-structured-test.ts
// Focused tests for radare2 opex-backed operand parsing.

import { selectConditionCode } from "../src/arch/Instructions.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { IRConstant, IRMemoryRef, IROpcode, IRRegister } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

const parser = new DisassemblyParser();

{
  const load = (address: string) =>
    parser.parseOp({ addr: 4, size: 4, opcode: "ldr x1, " + address });
  const ref = load("[sp, #-0x10]").operands[1];
  assert(
    "preserve a signed displacement in a fixed slot",
    ref instanceof IRMemoryRef && ref.base?.name === "sp" && ref.offset === -16,
  );
  for (
    const address of ["[sp, x0]", "[sp, 8]!", "[sp], 8", "[sp, x0, lsl 3]"]
  ) {
    assert(
      "reject non-fixed address " + address,
      !(load(address).operands[1] instanceof IRMemoryRef),
    );
  }
}

{
  const raw = { addr: 0x800, size: 4, disasm: "lea rax, [rbp - 0x08]" };
  const text = parser.parseOp(raw);
  const [, ref] = text.operands;
  assert(
    "fixed address fallback preserves displacement and display spelling",
    ref instanceof IRMemoryRef && ref.base?.name === "rbp" &&
      ref.offset === -8 &&
      text.operandSource === "text" &&
      text.displayOperands?.[1].toString() === "[rbp - 0x08]",
  );
  const indexed = parser.parseOp({
    ...raw,
    disasm: "lea rax, [rbp + rcx*4 - 8]",
  });
  assert(
    "text fallback cannot discard an index term",
    !(indexed.operands[1] instanceof IRMemoryRef),
  );
  const decoded = parser.parseOp({
    ...raw,
    opex: {
      operands: [
        { type: "reg", value: "rax" },
        { type: "mem", base: "rbp", index: "rcx", scale: 4, disp: 8 },
      ],
    },
  });
  const [, mem] = decoded.operands;
  assert(
    "decoded address overrides incompatible display text",
    mem instanceof IRMemoryRef && mem.offset === 8 &&
      mem.index?.name === "rcx" && mem.scale === 4,
  );
}

const stringId = {
  type: "imm",
  value: 1,
  kind: "string_id",
  address: 0x100000a2,
  byte_length: 11,
};
const hbcString = parser.parseOp({
  addr: 0x900,
  size: 4,
  disasm: "load_const_string r0, 1",
  mnemonic: "load_const_string",
  type: "load",
  ptr: stringId.address,
  ptrsize: stringId.byte_length,
  opex: { operands: [{ type: "reg", value: "r0" }, stringId] },
});
assert(
  "HBC string pointer length survives instruction parsing",
  hbcString.ptrsize === 11,
);

const nds32RegisterCall = parser.parseOp({
  addr: 0x1000,
  size: 4,
  disasm: "jral lp, ta",
  mnemonic: "jral",
  type: "rcall",
});

assert(
  "r2 register-call operation maps to call",
  nds32RegisterCall.opcode === IROpcode.Call,
);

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
  csel.condCode === "gt",
);
assert(
  "csel destination is a structured register",
  csel.operands[0] instanceof IRRegister,
);
assert(
  "csel keeps display operands for call/name fallback",
  Array.isArray(csel.displayOperands),
);

// Current r2 classifies ARM64 csinc as `null`; mnemonic semantics must still
// route it through conditional-move recovery so both lifted value arms survive.
const csinc = parser.parseOp({
  addr: 0x1002,
  size: 4,
  disasm: "csinc w21, w0, wzr, gt",
  mnemonic: "csinc",
  type: "null",
});
assert(
  "csinc mnemonic maps to conditional move despite null r2 type",
  csinc.opcode === IROpcode.Cmov,
);
assert(
  "text-only csinc retains its predicate",
  selectConditionCode(csinc) === "gt",
);
const structuredSelect = parser.parseOp({
  addr: 0x1002,
  size: 4,
  disasm: "csinc w21, w0, wzr, gt",
  type: "null",
  cond: "al",
  opex: {
    cc: "le",
    operands: [
      { type: "reg", value: "w21" },
      { type: "reg", value: "w0" },
      { type: "reg", value: "wzr" },
    ],
  },
});
assert(
  "opex wins over the always placeholder and display text",
  structuredSelect.opcode === IROpcode.Cmov &&
    structuredSelect.condCode === "le" &&
    selectConditionCode(structuredSelect) === "le",
);
const fixedSelect = parser.parseOp({
  addr: 0x1004,
  size: 4,
  disasm: "cmovl rax, qword [rdx + 8]",
  type: "cmov",
  cond: "al",
});
assert(
  "a suffix and fixed address survive text-only decoding",
  selectConditionCode(fixedSelect) === "l" &&
    fixedSelect.operands[1] instanceof IRMemoryRef &&
    fixedSelect.operands[1].offset === 8,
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
assert("cbnz condition is preserved", cbnz.condCode === "cbnz");
assert(
  "cbnz register operand is parsed",
  cbnz.operands[0] instanceof IRRegister &&
    (cbnz.operands[0] as IRRegister).name === "w0",
);
assert(
  "cbnz explicit target is preserved",
  cbnz.jump === 0x1010 && cbnz.fail === 0x100c,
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

assert("store op type is preserved", store.opType === "store");
assert(
  "store memory operand is structured",
  store.operands[1] instanceof IRMemoryRef,
);
assert(
  "store memory base is sp",
  (store.operands[1] as IRMemoryRef).base?.name === "sp",
);

// Structured operands must be used for ALL opcodes, not only cmp/cmov/store:
// complex memory operands would be shredded by the text comma-split.

const movSib = parser.parseOp({
  addr: 0x1014,
  size: 4,
  disasm: "mov eax, dword [rbp + rcx*4 + 4]",
  mnemonic: "mov",
  type: "mov",
  opex: {
    operands: [
      { size: 4, rw: 2, type: "reg", value: "eax" },
      {
        size: 4,
        rw: 1,
        type: "mem",
        base: "rbp",
        index: "rcx",
        scale: 4,
        disp: 4,
      },
    ],
  },
});

assert("mov maps to assign", movSib.opcode === IROpcode.Assign);
assert(
  "mov operands come from opex",
  movSib.operandSource === "opex",
);
assert(
  "mov SIB memory operand is structured",
  movSib.operands[1] instanceof IRMemoryRef,
);
{
  const mem = movSib.operands[1] as IRMemoryRef;
  assert("mov SIB base is rbp", mem.base?.name === "rbp");
  assert("mov SIB index is rcx", mem.index?.name === "rcx");
  assert("mov SIB scale is 4", mem.scale === 4);
  assert("mov SIB displacement is 4", mem.offset === 4);
}

const ldrShift = parser.parseOp({
  addr: 0x1018,
  size: 4,
  disasm: "ldr x0, [x1, x12, lsl 3]",
  mnemonic: "ldr",
  type: "load",
  opex: {
    operands: [
      { type: "reg", value: "x0" },
      {
        type: "mem",
        base: "x1",
        index: "x12",
        disp: 0,
        shift: { type: "lsl", value: 3 },
      },
    ],
  },
});

assert("ldr maps to assign", ldrShift.opcode === IROpcode.Assign);
assert(
  "ldr shifted memory operand is structured",
  ldrShift.operands[1] instanceof IRMemoryRef,
);
{
  const mem = ldrShift.operands[1] as IRMemoryRef;
  assert("ldr base is x1", mem.base?.name === "x1");
  assert("ldr index is x12", mem.index?.name === "x12");
  assert("ldr lsl 3 becomes scale 8", mem.scale === 8);
}

const addNoOpex = parser.parseOp({
  addr: 0x101c,
  size: 4,
  disasm: "add w0, w9, w8",
  mnemonic: "add",
  type: "add",
});

assert(
  "text fallback is tagged low-confidence",
  addNoOpex.operandSource === "text",
);
assert(
  "text fallback still splits plain register operands",
  addNoOpex.operands.length === 3 &&
    (addNoOpex.operands[1] as IRRegister).name === "w9",
);
