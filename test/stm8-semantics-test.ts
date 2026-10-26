import { ArchModel } from "../src/arch/ArchUtils.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRExpression,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { isStm8, liftStm8Instruction } from "../src/semantics/Stm8.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const profile = {
  alias_info: [
    { role_str: "PC", reg: "pc" },
    { role_str: "SP", reg: "sp" },
    { role_str: "A0", reg: "x" },
    { role_str: "A1", reg: "y" },
    { role_str: "A2", reg: "a" },
    { role_str: "R0", reg: "a" },
  ],
  reg_info: Object.entries({
    pc: [24, 0],
    sp: [16, 64],
    x: [16, 128],
    y: [16, 144],
    a: [8, 160],
    xl: [8, 128],
    xh: [8, 136],
    yl: [8, 144],
    yh: [8, 152],
    cc: [8, 168],
  })
    .map(([name, [size, offset]]) => ({ name, size, offset, type_str: "gpr" })),
};
const arch = ArchModel.fromRegisterProfile(profile);
const parser = new DisassemblyParser(arch);
assert("raw STM8 identified by register bank", isStm8(arch));
assert(
  "unrelated register bank is not STM8",
  !isStm8(ArchModel.fromRegisterProfile()),
);
const state: Record<string, number> = {
  sp: 0x300,
  x: 0xbeef,
  y: 0x40,
  a: 0,
  stm8_c: 1,
  stm8_v: 1,
};
const memory = new Map<number, number>();
let reads = 0;
function address(m: MemoryExpression): number {
  return (m.memref.base ? state[m.memref.base.name] : 0) + m.memref.offset;
}
function evaluate(e: IRExpression): number {
  if (e instanceof ConstantExpression) return Number(e.constant.value);
  if (e instanceof RegisterExpression) return state[e.register.name] ?? 0;
  if (e instanceof MemoryExpression) {
    reads++;
    return memory.get(address(e)) ?? 0;
  }
  if (e instanceof UnaryOpExpression) {
    return e.op === "!" ? +!evaluate(e.operand) : -evaluate(e.operand);
  }
  if (e instanceof AssignExpression) {
    const value = evaluate(e.src);
    if (e.dst instanceof RegisterExpression) {
      state[e.dst.register.name] = value & (2 ** e.dst.register.size - 1);
    } else if (e.dst instanceof MemoryExpression) {
      memory.set(address(e.dst), value & 255);
    } else throw Error("unmodeled destination");
    return value;
  }
  if (e instanceof ConditionalEffectExpression) {
    for (const effect of evaluate(e.condition) ? e.whenTrue : e.whenFalse) {
      evaluate(effect);
    }
    return 0;
  }
  if (e instanceof BinaryOpExpression) {
    const a = evaluate(e.left), b = evaluate(e.right);
    switch (e.op) {
      case "+":
        return a + b;
      case "-":
        return a - b;
      case "*":
        return a * b;
      case "&":
        return a & b;
      case "|":
        return a | b;
      case "^":
        return a ^ b;
      case "<<":
        return a << b;
      case ">>":
        return a >>> b;
      case "==":
        return +(a === b);
      case "!=":
        return +(a !== b);
      case "<":
        return +(a < b);
      case ">":
        return +(a > b);
      case "&&":
        return +(!!a && !!b);
      case "||":
        return +(!!a || !!b);
    }
  }
  throw Error(`unmodeled expression ${e}`);
}
function raw(bytes: string, opcode: string, extra = {}) {
  return { addr: 0x8000, size: bytes.length / 2, bytes, opcode, ...extra };
}
function run(bytes: string, opcode: string, extra = {}) {
  const operation = raw(bytes, opcode, extra);
  const inst = parser.parseOp(operation);
  const effects = liftStm8Instruction(operation, inst);
  for (const effect of effects) evaluate(effect);
  return effects;
}
run("89", "pushw x");
assert(
  "PUSHW uses next-free stack convention and big endian word",
  state.sp === 0x2fe && memory.get(0x2ff) === 0xbe &&
    memory.get(0x300) === 0xef,
);
state.x = 0;
run("85", "popw x");
assert("POPW restores word and SP", state.sp === 0x300 && state.x === 0xbeef);
memory.set(0x42, 0x81);
memory.set(0x43, 0x23);
reads = 0;
run("90de0002", "ldw y, [y + 0x0002]");
assert(
  "word load samples indexed address before overwriting base",
  state.y === 0x8123 && reads === 2 && state.stm8_n === 1,
);
state.stm8_z = 1;
run("97", "ld xl, a");
assert(
  "register-to-register LD preserves flags",
  state.stm8_z === 1 && state.stm8_c === 1 && state.stm8_v === 1,
);
memory.set(0x5123, 0xa5);
reads = 0;
run("72145123", "bset [0x5123], 2");
assert(
  "bit set preserves other bits and flags",
  memory.get(0x5123) === 0xa5 && reads === 1 && state.stm8_z === 1,
);
run("72155123", "bres [0x5123], 2");
assert("bit reset clears only selected bit", memory.get(0x5123) === 0xa1);
reads = 0;
state.pc = 0;
run("7208512305", "btjt [0x5123], 4, 0x800a", { jump: 0x800a });
assert(
  "BTJT updates carry even on fallthrough and samples memory once",
  state.pc === 0 && state.stm8_c === 0 && reads === 1,
);
run("725f5123", "clr [0x5123]");
assert(
  "long direct CLR models flags and memory",
  memory.get(0x5123) === 0 && state.stm8_z === 1 && state.stm8_n === 0,
);
state.a = 0x80;
run("a101", "cp a, 0x01");
assert(
  "compare sets signed overflow separately from unsigned borrow",
  state.stm8_c === 0 && state.stm8_v === 1 && state.stm8_n === 0 &&
    state.stm8_z === 0,
);
state.pc = 0;
run("2f05", "jrslt 0x8007", { jump: 0x8007 });
assert("signed branch uses N xor V", state.pc === 0x8007);
for (
  const [bytes, opcode] of [
    ["92c612", "ld a, [0x12]"],
    ["723f1234", "clr [0x1234]"],
    ["80", "iret"],
  ]
) {
  const op = raw(bytes, opcode);
  const inst = parser.parseOp(op);
  assert(
    `unsupported instruction stays visible: ${opcode}`,
    liftStm8Instruction(op, inst)[0] instanceof UnknownEffectExpression &&
      !!inst.unlifted?.length,
  );
}

// Boundary arithmetic exercises carry chains independently of firmware.
for (
  const [a, b, carry] of [
    [255, 0, 1],
    [127, 0, 1],
    [0, 255, 1],
    [128, 127, 0],
    [0, 0, 1],
  ]
) {
  const byte = b.toString(16).padStart(2, "0");
  const signedA = a < 128 ? a : a - 256, signedB = b < 128 ? b : b - 256;
  state.a = a;
  state.stm8_c = carry;
  run(`a9${byte}`, `adc a, 0x${byte}`);
  const sum = a + b + carry, signedSum = signedA + signedB + carry;
  assert(
    `ADC result/carry/overflow ${a}+${b}+${carry}`,
    state.a === (sum & 255) &&
      state.stm8_c === +(sum > 255) &&
      state.stm8_v === +(signedSum < -128 || signedSum > 127),
  );
  state.a = a;
  state.stm8_c = carry;
  run(`a2${byte}`, `sbc a, 0x${byte}`);
  const difference = a - b - carry,
    signedDifference = signedA - signedB - carry;
  assert(
    `SBC result/borrow/overflow ${a}-${b}-${carry}`,
    state.a === (difference & 255) &&
      state.stm8_c === +(difference < 0) &&
      state.stm8_v === +(signedDifference < -128 || signedDifference > 127),
  );
}
state.stm8_c = 1;
state.a = 127;
run("4c", "inc a");
assert(
  "INC signed overflow preserves carry",
  state.a === 128 && state.stm8_v === 1 && state.stm8_c === 1,
);
run("4a", "dec a");
assert(
  "DEC signed overflow preserves carry",
  state.a === 127 && state.stm8_v === 1 && state.stm8_c === 1,
);
state.a = 0x81;
run("44", "srl a");
assert("SRL shifts in zero", state.a === 0x40 && state.stm8_c === 1);
state.a = 0x81;
run("47", "sra a");
assert("SRA preserves sign", state.a === 0xc0 && state.stm8_c === 1);
state.a = 0x80;
state.stm8_c = 1;
run("49", "rlc a");
assert("RLC shifts through carry", state.a === 1 && state.stm8_c === 1);
state.a = 1;
state.stm8_c = 1;
run("46", "rrc a");
assert("RRC shifts through carry", state.a === 0x80 && state.stm8_c === 1);
const savedFlags = [state.stm8_z, state.stm8_n, state.stm8_c, state.stm8_v];
state.sp = 0x100;
run("5b04", "add sp, 0x04");
assert(
  "stack adjustment uses 16 bits without changing flags",
  state.sp === 0x104 &&
    savedFlags.every((v, i) =>
      v === [state.stm8_z, state.stm8_n, state.stm8_c, state.stm8_v][i]
    ),
);
state.x = 0x1234;
run("a31000", "cpw x, 0x1000");
assert(
  "CPW temporaries retain their full width",
  state.stm8_c === 0 && state.stm8_z === 0 && state.stm8_n === 0,
);

// Independent synthetic function, with the result register in ABI slot A2.
// Probing that slot must not delete an earlier call when A0/A1 are absent.
const ops = [
  raw("cd8100", "call 0x8100", { type: "call", jump: 0x8100 }),
  {
    ...raw("cd8200", "call 0x8200", { type: "call", jump: 0x8200 }),
    addr: 0x8003,
  },
  { ...raw("a62a", "ld a, 0x2a"), addr: 0x8006 },
  { ...raw("81", "ret", { type: "ret" }), addr: 0x8008 },
];
const r2: any = {
  getRegisterProfile: () => profile,
  analyzeAll() {},
  getFunctions: () => [{ name: "synthetic", addr: 0x8000, size: 9 }],
  getFunctionCFG: () => ({ blocks: [{ addr: 0x8000, ops, succs: [] }] }),
  getFunctionVars: () => [],
  getComments: () => [],
  getStrings: () => [],
  getStructsJson: () => [],
  getEnumsJson: () => ({}),
  getNameAt: (addr: number) =>
    addr === 0x8100 ? "first" : addr === 0x8200 ? "second" : undefined,
};
const ir = new IRBuilder(r2).buildIRForFunctionAt(0x8000)!;
const code = new CCodeGenerator().generateFunction(
  new Structurer(r2).structure(ir),
);
assert(
  "STM8 integrates with builder, structurer and codegen",
  code.includes("return 42;") && !code.includes("unknown_effect"),
);
assert(
  "discarded noncontiguous argument probes preserve both calls",
  code.includes("first();") && code.includes("second();"),
);

// Exhaustive byte products, with nonzero high bytes and every CC byte.
for (const [bytes, name, other] of [["42", "x", "y"], ["9042", "y", "x"]]) {
  const op = raw(bytes, `mul ${name}, a`);
  const inst = parser.parseOp(op);
  const effects = liftStm8Instruction(op, inst);
  for (let a = 0; a < 256; a++) {
    for (let b = 0; b < 256; b++) {
      state[name] = (0xa5 << 8) | b;
      state[other] = 0xcafe;
      state.a = a;
      state.cc = a ^ b;
      state.stm8_c = state.stm8_h = 1;
      state.stm8_z = 1;
      state.stm8_n = 0;
      state.stm8_v = 1;
      for (const effect of effects) evaluate(effect);
      if (
        state[name] !== a * b || state[other] !== 0xcafe || state.a !== a ||
        state.cc !== ((a ^ b) & 0xee) || state.stm8_c !== 0 ||
        state.stm8_h !== 0 ||
        state.stm8_z !== 1 || state.stm8_n !== 0 || state.stm8_v !== 1
      ) {
        throw Error(`MUL ${name} failed for ${a} * ${b}`);
      }
    }
  }
  console.log(`PASS MUL ${name}, A: all 65536 operand pairs and all CC bytes`);
}
