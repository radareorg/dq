import { ArchModel } from "../src/arch/ArchUtils.ts";
import { DelayedControlFlow } from "../src/analysis/DelayedControlFlow.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import {
  liftSparcInstruction,
  sparcDelayAdapter,
} from "../src/semantics/SparcDelaySlots.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const names = [
  "psr",
  "pc",
  "npc",
  ...Array.from(
    { length: 32 },
    (_, i) =>
      i === 14
        ? "sp"
        : i === 30
        ? "fp"
        : `${["g", "o", "l", "i"][i >> 3]}${i & 7}`,
  ),
];
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "SP", reg: "sp" }],
  reg_info: names.map((name, i) => ({
    name,
    size: 32,
    offset: i * 32,
    type_str: "gpr",
  })),
});
const parser = new DisassemblyParser(arch);
const reg = (value: string) => ({ type: "reg", value });
const imm = (value: number) => ({ type: "imm", value });
const mem = (base: string, disp = 0) => ({ type: "mem", base, disp });
function op(
  addr: number,
  bytes: string,
  opcode: string,
  type: string,
  operands: any[],
  jump?: number,
): InstructionInfo {
  return { addr, size: 4, bytes, opcode, type, opex: { operands }, jump };
}
function ordinary(raw: InstructionInfo): IRInstruction {
  const inst = parser.parseOp(raw);
  const effects = liftSparcInstruction(raw, arch, inst);
  inst.expr = effects?.at(-1);
  if (effects && effects.length > 1) inst.exprs = effects;
  if (effects === undefined) {
    inst.expr = new UnknownEffectExpression(
      "unsupported SPARC instruction",
      [],
    );
  }
  return inst;
}
function lower(raw: InstructionInfo[], incomingSlot = false) {
  const terminal = raw.findLast((operation) =>
    sparcDelayAdapter.recognizes(operation, arch)
  )!;
  const block: BasicBlockInfo = {
    addr: raw[0].addr,
    ops: raw,
    succs: [],
    jump: terminal.jump,
  };
  const cfg = {
    blocks: [
      block,
      ...(incomingSlot
        ? [{ addr: terminal.addr + 4, ops: [], succs: [] }]
        : []),
    ],
  };
  const stage = new DelayedControlFlow(
    cfg,
    arch,
    new EsilParser(arch.getRegisterSizes(), "pc"),
    [sparcDelayAdapter],
  );
  const fn = new IRFunction("sparc_sample", block.addr);
  const bb = fn.createBlock(block.addr);
  for (const operation of raw) {
    const inst = parser.parseOp(operation);
    const lift = stage.lift(block, operation, inst, bb.instructions);
    if (lift) {
      inst.expr = lift.effects.at(-1);
      if (lift.effects.length > 1) inst.exprs = lift.effects;
      if (!lift.complete) inst.unlifted = lift.unliftedTokens;
    } else {
      const lifted = ordinary(operation);
      Object.assign(inst, lifted);
    }
    bb.addInstruction(inst);
  }
  stage.normalize(fn, bb);
  return { fn, bb, block };
}
function run(
  instructions: readonly IRInstruction[],
  initial: Record<string, bigint>,
) {
  const state = { ...initial };
  const memory = new Map<bigint, bigint>();
  const calls: bigint[] = [];
  let reads = 0;
  const address = (expression: MemoryExpression): bigint => {
    const ref = expression.memref;
    return (ref.base ? state[ref.base.name] ?? 0n : 0n) + BigInt(ref.offset) +
      (ref.index ? state[ref.index.name] ?? 0n : 0n);
  };
  const evaluate = (expression: IRExpression): bigint => {
    if (expression instanceof ConstantExpression) {
      return BigInt(expression.constant.value);
    }
    if (expression instanceof RegisterExpression) {
      return state[expression.register.name] ?? 0n;
    }
    if (expression instanceof MemoryExpression) {
      reads++;
      return memory.get(address(expression)) ?? 0n;
    }
    if (expression instanceof BinaryOpExpression) {
      const a = evaluate(expression.left), b = evaluate(expression.right);
      switch (expression.op) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "&":
          return a & b;
        case "|":
          return a | b;
        case "^":
          return a ^ b;
        case "==":
          return BigInt(a === b);
        case "!=":
          return BigInt(a !== b);
        case "<":
          return BigInt(a < b);
        case ">":
          return BigInt(a > b);
        case "<=":
          return BigInt(a <= b);
        case ">=":
          return BigInt(a >= b);
        case "signext":
          return BigInt.asIntN(Number(b), a);
      }
    }
    if (expression instanceof AssignExpression) {
      const result = evaluate(expression.src);
      if (expression.dst instanceof RegisterExpression) {
        state[expression.dst.register.name] = result;
      } else if (expression.dst instanceof MemoryExpression) {
        memory.set(address(expression.dst), result);
      }
      return result;
    }
    if (expression instanceof ConditionalEffectExpression) {
      for (
        const effect of evaluate(expression.condition)
          ? expression.whenTrue
          : expression.whenFalse
      ) evaluate(effect);
      return 0n;
    }
    throw Error(`unhandled IR: ${expression}`);
  };
  for (const inst of instructions) {
    for (const effect of instructionExprs(inst)) evaluate(effect);
    if (inst.isCall()) calls.push(state.o0);
  }
  return { state, memory, calls, reads };
}

// Actual Solaris SPARC ls set_quoting_style instruction encodings/opex.
const cmp = () =>
  op(0x1000, "80a22000", "cmp o0, 0", "cmp", [reg("o0"), imm(0)]);
const mov = (addr = 0x1008) =>
  op(addr, "90102001", "mov 1, o0", "mov", [imm(1), reg("o0")]);
const nop = (addr: number) => op(addr, "01000000", "nop", "nop", []);
const store = (addr: number) =>
  op(addr, "d2220000", "st o1, [o0]", "store", [reg("o1"), mem("o0")]);
const compare = ordinary(cmp());
assert(
  "byte-checked CMP uses the existing implicit-condition IR abstraction",
  compare.opcode === IROpcode.Cmp && !compare.expr &&
    compare.setsFlags === true,
);

for (const condition of ["be", "bne"]) {
  const branch = op(
    0x1004,
    condition === "be" ? "02800003" : "12800003",
    `${condition} 0x1010`,
    "cjmp",
    [imm(0x1010)],
    0x1010,
  );
  const result = lower([cmp(), branch, mov()]);
  for (const input of [0n, 8n]) {
    const executed = run(result.bb.instructions, { o0: input });
    assert(
      `${condition} samples the condition before its slot overwrites o0 (${input})`,
      executed.state.o0 === 1n &&
        (executed.state.pc === 0x1010n) ===
          (condition === "be" ? input === 0n : input !== 0n),
    );
  }
}
{
  const branch = op(
    0x1004,
    "22800003",
    "be,a 0x1010",
    "cjmp",
    [imm(0x1010)],
    0x1010,
  );
  const result = lower([cmp(), branch, store(0x1008)]);
  for (const input of [0n, 8n]) {
    const executed = run(result.bb.instructions, { o0: input, o1: 77n });
    assert(
      `conditional annul executes the slot only on the taken edge (${input})`,
      executed.memory.has(input) === (input === 0n),
    );
  }
}
{
  const branch = op(
    0x1000,
    "30800002",
    "ba,a 0x1008",
    "jmp",
    [imm(0x1008)],
    0x1008,
  );
  const result = lower([branch, store(0x1004)]);
  const executed = run(result.bb.instructions, { o0: 8n, o1: 77n });
  assert(
    "unconditional annul never executes its physical slot",
    executed.memory.size === 0 && executed.state.pc === 0x1008n,
  );
}
{
  const branch = op(
    0x1000,
    "10800002",
    "ba 0x1008",
    "cjmp",
    [imm(0x1008)],
    0x1008,
  );
  const result = lower([branch, store(0x1004)]);
  const executed = run(result.bb.instructions, { o0: 8n, o1: 77n });
  assert(
    "raw unconditional branch proof corrects a decoder's false edge",
    result.block.succs.length === 1 && result.block.succs[0] === 0x1008 &&
      executed.memory.get(8n) === 77n,
  );
}
{
  const call = op(
    0x1000,
    "40000004",
    "call 0x1010",
    "call",
    [imm(0x1010)],
    0x1010,
  );
  const slot = op(0x1004, "90022007", "add o0, 7, o0", "add", [
    reg("o0"),
    imm(7),
    reg("o0"),
  ]);
  const executed = run(lower([call, slot]).bb.instructions, { o0: 5n });
  assert(
    "SPARC call arguments include slot writes and link stores the call PC",
    executed.calls[0] === 12n && executed.state.o7 === 0x1000n,
  );
}
{
  const ret = op(0x1000, "81c3e008", "retl", "ret", []);
  const executed = run(lower([ret, store(0x1004)]).bb.instructions, {
    o0: 8n,
    o1: 77n,
    o7: 0x3000n,
  });
  assert(
    "return delay-slot stores execute before the sampled return transfer",
    executed.memory.get(8n) === 77n && executed.state.pc === 0x3008n,
  );
}
for (
  const unknown of [
    op(0x1004, "9de3bfa0", "save sp, -0x60, sp", "null", [
      reg("sp"),
      imm(-96),
      reg("sp"),
    ]),
    op(0x1004, "01000000", "mystery", "null", []),
    mov(0x1004),
  ]
) {
  const branch = op(
    0x1008,
    "02800003",
    "be 0x1014",
    "cjmp",
    [imm(0x1014)],
    0x1014,
  );
  const prior = [compare, ordinary(unknown)];
  assert(
    `comparison recovery rejects intervening ${unknown.opcode}`,
    sparcDelayAdapter.decode(
      branch,
      parser.parseOp(branch),
      arch,
      new EsilParser(),
      prior,
    ) === undefined,
  );
}
{
  const branch = op(
    0x1004,
    "02800003",
    "be 0x1010",
    "cjmp",
    [imm(0x1010)],
    0x1010,
  );
  const result = lower([cmp(), branch, mov()], true);
  assert(
    "a slot with an independent CFG entry remains opaque",
    result.bb.instructions.some((inst) =>
      inst.expr instanceof UnknownEffectExpression
    ),
  );
}
{
  const load = op(0x1000, "c0020000", "ld [o0], g0", "load", [
    mem("o0"),
    reg("g0"),
  ]);
  const executed = run([ordinary(load)], { o0: 8n });
  assert(
    "a discarded load still performs the memory read",
    executed.reads === 1,
  );
}
for (
  const raw of [
    { ...cmp(), bytes: "0020a280" },
    { ...cmp(), opex: { operands: [reg("o1"), imm(0)] } },
    { ...mov(), bytes: undefined },
  ]
) {
  assert(
    "missing, opposite-endian, or inconsistent byte/operand evidence is rejected",
    liftSparcInstruction(raw, arch, parser.parseOp(raw)) === undefined,
  );
}
