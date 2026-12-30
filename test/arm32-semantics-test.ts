// Independent ARM32/Thumb lifting examples, without firmware input.
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { VarRefExpr } from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  beforeArmAllocation,
  recoverArmStackAlias,
} from "../src/semantics/ArmStackAlias.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../src/r2/RadareInterface.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const sizes = new Map(
  [...Array.from({ length: 13 }, (_, i) => `r${i}`), "sp", "lr", "pc", "cpsr"]
    .map((name) => [name, 32] as [string, number]),
);
const parser = new EsilParser(sizes, "pc", true);
function load(esil: string): MemoryExpression {
  const lifted = parser.liftAll(esil);
  const assignment = lifted.effects[0];
  if (
    !lifted.complete || !(assignment instanceof AssignExpression) ||
    !(assignment.src instanceof MemoryExpression)
  ) throw Error(`expected complete memory load: ${esil}`);
  return assignment.src;
}
const indexed = load("r1,r0,+,0xffffffff,&,[1],r2,=").memref;
assert(
  "full-width ARM address masks preserve both registers and access width",
  indexed.base?.name === "r0" && indexed.index?.name === "r1" &&
    indexed.size === 1 && indexed.sizeUnit === "bytes",
);
const scaled = load("2,r1,<<,r0,+,0xffffffff,&,[4],r2,=").memref;
assert(
  "masked scaled addresses retain their index scale",
  scaled.base?.name === "r0" && scaled.index?.name === "r1" &&
    scaled.scale === 4,
);
const pool = load("2,2,0x1006,>>,<<,8,+,0xffffffff,&,[4],r0,=").memref;
assert(
  "Thumb literal addresses align the architectural PC before adding offsets",
  !pool.base && !pool.index && pool.offset === 0x100c,
);
const truncated = load("r0,0xffff,&,[4],r3,=").memref;
assert(
  "narrow address masks remain explicit truncations",
  truncated.base?.name === "r0" && truncated.addressMask === 0xffffn &&
    truncated.size === 4 && truncated.sizeUnit === "bytes",
);
// A single base and index cannot express these addresses. Check the
// arithmetic feeding the load, including wraparound at the target width.
const inputs = { r0: 0xfffffff1n, r1: 9n, r2: 17n };
for (
  const [address, expected] of [
    ["r0,r1,+,r2,+", inputs.r0 + inputs.r1 + inputs.r2],
    ["r1,r0,-", inputs.r0 - inputs.r1],
    ["r0,2,*,r1,4,*,+", inputs.r0 * 2n + inputs.r1 * 4n],
  ] as const
) {
  const lifted = parser.liftAll(`${address},[4],r3,=`);
  const [compute, read] = lifted.effects;
  const ref =
    read instanceof AssignExpression && read.src instanceof MemoryExpression
      ? read.src.memref
      : undefined;
  assert(
    `load from the complete computed address: ${address}`,
    lifted.complete && lifted.effects.length === 2 &&
      compute instanceof AssignExpression &&
      compute.dst instanceof RegisterExpression &&
      compute.dst.register.temporary === true &&
      compute.dst.register.size === 32 &&
      BigInt.asUintN(32, evaluate(compute.src, inputs)) ===
        BigInt.asUintN(32, expected) &&
      read instanceof AssignExpression &&
      read.dst instanceof RegisterExpression &&
      read.dst.register.name === "r3" && ref?.base?.temporary === true &&
      ref.base.name === compute.dst.register.name && !ref.index &&
      !ref.offset &&
      ref.address.bits === 32 && ref.addressMask === undefined &&
      ref.size === 4 && ref.sizeUnit === "bytes",
  );
}
const popped = parser.liftAll("pc,r4,2,sp,[*],8,sp,+=");
assert(
  "multi-register loads and stack writeback are complete",
  popped.complete,
);
const [first, second, writeback] = popped.effects as AssignExpression[];
assert(
  "POP restores registers in order with 32-bit strides in Thumb mode",
  first.dst instanceof RegisterExpression && first.dst.register.name === "r4" &&
    second.dst instanceof RegisterExpression &&
    second.dst.register.name === "pc" &&
    first.src instanceof MemoryExpression && first.src.memref.offset === 0 &&
    second.src instanceof MemoryExpression && second.src.memref.offset === 4 &&
    second.src.memref.size === 4 &&
    writeback.dst instanceof RegisterExpression &&
    writeback.dst.register.name === "sp",
);
for (
  const esil of [
    "r4,r0,sp,[*]", // dynamic count
    "r4,129,sp,[*]", // unreasonable count
    "r4,2,sp,[*]", // missing destination
    "r1,r0,2,r0,[*]", // first load would clobber the second load's base
  ]
) {
  const lifted = parser.liftAll(esil);
  assert(
    `invalid register lists remain explicit unknown effects: ${esil}`,
    !lifted.complete && lifted.effects[0] instanceof UnknownEffectExpression,
  );
}
const flags = parser.liftAll("5,r0,==,$z,zf,:=,32,$b,!,cf,:=");
assert(
  "ARM flags survive lifting so subsequent predicated instructions can read them",
  flags.complete && flags.effects.length === 2 &&
    flags.effects.every((effect) => effect instanceof AssignExpression),
);
const borrow = parser.liftAll("5,r0,==,32,$b,cf,:=");
const borrowWrite = borrow.effects[0];
const borrowValue = borrowWrite instanceof AssignExpression
  ? borrowWrite.src
  : undefined;
assert(
  "borrow compares unsigned ARM32 operands",
  borrowValue instanceof BinaryOpExpression &&
    borrowValue.left instanceof ConversionExpression &&
    borrowValue.left.operation === "uint32_t" &&
    borrowValue.right instanceof ConversionExpression &&
    borrowValue.right.operation === "uint32_t",
);
const conditional = parser.liftAll("cf,?{,7,r0,=,}");
assert(
  "ARM predication remains a conditional effect",
  conditional.complete &&
    conditional.effects[0] instanceof ConditionalEffectExpression,
);

function evaluate(
  expr: IRExpression,
  registers: Record<string, bigint>,
): bigint {
  if (expr instanceof ConstantExpression) return BigInt(expr.constant.value);
  if (expr instanceof RegisterExpression) return registers[expr.register.name];
  if (expr instanceof ConversionExpression) {
    const value = evaluate(expr.value, registers);
    const bits = Number(expr.operation.match(/\d+/)?.[0]);
    return expr.operation.startsWith("u")
      ? BigInt.asUintN(bits, value)
      : BigInt.asIntN(bits, value);
  }
  if (expr instanceof UnaryOpExpression) {
    const value = evaluate(expr.operand, registers);
    if (expr.op === "!") return value === 0n ? 1n : 0n;
    if (expr.op === "~") return ~value;
  }
  if (expr instanceof BinaryOpExpression) {
    const left = evaluate(expr.left, registers),
      right = evaluate(expr.right, registers);
    switch (expr.op) {
      case "+":
        return left + right;
      case "-":
        return left - right;
      case "*":
        return left * right;
      case "&":
        return left & right;
      case "^":
        return left ^ right;
      case "==":
        return left === right ? 1n : 0n;
      case "!=":
        return left !== right ? 1n : 0n;
      case "<":
        return left < right ? 1n : 0n;
      case ">":
        return left > right ? 1n : 0n;
    }
  }
  throw Error(`unhandled test expression ${expr}`);
}
const flagSuffix = "$z,zf,:=,31,$s,nf,:=,32,$b,!,cf,:=,31,$o,vf,:=";
for (
  const [left, right, expected] of [
    [0, 1, [0, 1, 0, 0]],
    [0x80000000, 1, [0, 0, 1, 1]],
    [0x7fffffff, 0xffffffff, [0, 1, 0, 1]],
    [0xffffffff, 0xffffffff, [1, 0, 1, 0]],
  ] as const
) {
  const state: Record<string, bigint> = { r0: BigInt(left), r1: BigInt(right) };
  for (const effect of parser.liftAll(`r1,r0,==,${flagSuffix}`).effects) {
    const assignment = effect as AssignExpression;
    state[(assignment.dst as RegisterExpression).register.name] = evaluate(
      assignment.src,
      state,
    );
  }
  assert(
    `CMP flags preserve signed overflow and unsigned borrow: ${left} - ${right}`,
    ["zf", "nf", "cf", "vf"].every((flag, i) =>
      state[flag] === BigInt(expected[i])
    ),
  );
}
for (
  const [left, right, expected] of [
    [0xffffffff, 1, [1, 0, 1, 0]],
    [0x7fffffff, 1, [0, 1, 0, 1]],
    [0x80000000, 0x80000000, [1, 0, 1, 1]],
  ] as const
) {
  const state: Record<string, bigint> = { r0: BigInt(left), r1: BigInt(right) };
  const esil = `r1,r0,+,0xffffffff,&,r0,=,${
    flagSuffix.replace("32,$b,!", "31,$c")
  }`;
  for (const effect of parser.liftAll(esil).effects) {
    const assignment = effect as AssignExpression;
    const destination = assignment.dst as RegisterExpression;
    state[destination.register.name] = BigInt.asUintN(
      destination.register.size,
      evaluate(assignment.src, state),
    );
  }
  assert(
    `ADD flags distinguish carry and signed overflow: ${left} + ${right}`,
    ["zf", "nf", "cf", "vf"].every((flag, i) =>
      state[flag] === BigInt(expected[i])
    ),
  );
}

const profile = {
  alias_info: [
    { role_str: "A0", reg: "r0" },
    { role_str: "R0", reg: "r0" },
    { role_str: "SP", reg: "sp" },
    { role_str: "PC", reg: "pc" },
    { role_str: "LR", reg: "lr" },
  ],
  reg_info: [...sizes].map(([name, size], i) => ({
    name,
    size,
    offset: i * 32,
  })),
};
const scalar32 = ArchModel.fromRegisterProfile({
  ...profile,
  reg_info: [...profile.reg_info, { name: "s0", size: 32, offset: 1024 }],
}).forTarget("arm").forFunction().copy();
assert(
  "ARM32 floating-point recovery never infers AArch64 from a missing x0",
  scalar32.arm.vfp && !scalar32.arm.aarch64 && scalar32.arm.flagBits === 32,
);
const renamed = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "PC", reg: "next" }],
  reg_info: [{ name: "next", size: 32 }, {
    name: "negative",
    type_str: "flg",
    size: 1,
  }],
}).forTarget("arm");
assert(
  "renamed flags and PC establish 32-bit arithmetic independently of VFP",
  renamed.arm.literalPool && renamed.arm.flagBits === 32 && !renamed.arm.vfp,
);
const other = scalar32.forTarget("other");
const flagTest = "5,r0,==,$z,zf,:=";
const armFlags = EsilParser.forArch(scalar32).liftAll(flagTest).effects;
const kept =
  EsilParser.forArch(other, { keepFlagWrites: true }).liftAll(flagTest).effects;
assert(
  "keeping writes for effect analysis does not impose ARM32 truncation",
  armFlags[0] instanceof AssignExpression &&
    kept[0] instanceof AssignExpression &&
    armFlags[0].src instanceof BinaryOpExpression &&
    kept[0].src instanceof BinaryOpExpression &&
    armFlags[0].src.left instanceof ConversionExpression &&
    armFlags[0].src.left.operation === "uint32_t" &&
    !(kept[0].src.left instanceof ConversionExpression),
);
assert(
  "a non-ARM decoder overrides matching register names",
  !other.arm.literalPool && !other.arm.flagBits && !other.arm.vfp,
);

function literalLoad(
  order: "little" | "big" | undefined,
  bytes: number[],
  target = "",
  pc = "pc",
) {
  const ops = [{
    addr: 0x1000,
    size: 4,
    bytes: "08009fe5",
    opcode: "ldr r0, [pc, 8]",
    type: "load",
    ptr: 0x1010,
    esil: "8,0x1008,+,0xffffffff,&,[4],r0,=",
    opex: { operands: [{ type: "mem", base: pc, disp: 8 }] },
  }];
  const r2 = armClient(ops, order, bytes, target, pc);
  const ir = new IRBuilder(r2).buildIRForFunctionAt(0x1000);
  const load = ir?.entryBlock.instructions[0]?.expr;
  if (!(load instanceof AssignExpression)) throw Error("missing literal load");
  return load.src;
}
for (
  const [order, bytes] of [
    ["little", [0x78, 0x56, 0x34, 0x12]],
    ["big", [0x12, 0x34, 0x56, 0x78]],
  ] as const
) {
  const value = literalLoad(order, [...bytes]);
  assert(
    `ARM literal pools use the binary's ${order} endian byte order`,
    value instanceof ConstantExpression && value.constant.value === 0x12345678,
  );
}
assert(
  "unknown endianness keeps the literal memory read",
  literalLoad(undefined, [0x78, 0x56, 0x34, 0x12]) instanceof MemoryExpression,
);
assert(
  "short reads do not fabricate literal values",
  literalLoad("little", [0x78]) instanceof MemoryExpression,
);
assert(
  "out-of-range bytes cannot turn into a plausible pool value",
  literalLoad("big", [0, 0, 0, 256]) instanceof MemoryExpression,
);
assert(
  "overlapping register names cannot identify an unrelated target as ARM",
  literalLoad("little", [1, 0, 0, 0], "other") instanceof MemoryExpression,
);
assert(
  "ARM literal loads use the configured PC role without requiring a status register",
  literalLoad("little", [1, 0, 0, 0], "arm", "iptr") instanceof
    ConstantExpression,
);
const highWord = literalLoad("little", [0xff, 0xff, 0xff, 0xff]);
assert(
  "a literal word retains all 32 bits",
  highWord instanceof ConstantExpression &&
    highWord.constant.value === 0xffffffff,
);

function armClient(
  ops: InstructionInfo[],
  order: "big" | "little" | undefined,
  bytes: number[],
  target: string,
  pc: string,
): Radare2Interface {
  return {
    analyzeAll() {},
    getArchitecture: () => target,
    getRegisterProfile: () =>
      pc === "pc" ? profile : {
        alias_info: [{ role_str: "PC", reg: pc }],
        reg_info: [pc, "r0"].map((name, i) => ({
          name,
          size: 32,
          offset: i * 32,
        })),
      },
    getFunctions:
      () => [{ name: "literal", addr: 0x1000, size: 4, callconv: "unknown" }],
    getFunctionCFG: () => ({ blocks: [{ addr: 0x1000, ops, succs: [] }] }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getFunctionTypesJson: () => [],
    getFunctionTypesC: () => "",
    getStructsC: () => "",
    getEnumsC: () => "",
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getByteOrder: () => order,
    readBytes: (address: number, size: number) =>
      address === 0x1010 && size === 4 ? bytes : [],
  };
}

for (
  const variant of ["blx", "conditional", "missing link", "operand mismatch"]
) {
  const op: InstructionInfo = {
    addr: 0x1000,
    size: 2,
    bytes: "9847",
    opcode: "blx r3",
    mnemonic: "blx",
    type: variant === "conditional" ? "uccall" : "rcall",
    opex: { operands: [{ type: "reg", value: "r3" }] },
    regs_read: ["pc", "r3"],
    regs_write: variant === "missing link" ? ["pc"] : ["lr", "pc"],
    esil:
      "r3,0,|,pc,1,|,lr,:=,DUP,pc,:=,DUP,1,&,?{,16,BITS,1,tf,:=,0xfffffffe,&,pc,:=,}{,7,TRAP,}",
  };
  if (variant === "operand mismatch") op.opex = undefined;
  const r2 = armClient([op], "little", [], "arm", "pc");
  const inst = new IRBuilder(r2).buildIRForFunctionAt(0x1000)?.entryBlock
    .instructions[0];
  const expr = inst?.expr;
  assert(
    "register branch with link " + variant,
    variant === "blx"
      ? !!inst?.isCall() && !inst.unlifted &&
        expr instanceof AssignExpression &&
        expr.src instanceof RegisterExpression &&
        expr.src.register.name === "r3"
      : !!inst?.unlifted?.length,
  );
}

for (
  const mode of [
    "fixed",
    "biased",
    "unadjusted slot",
    "byte",
    "halfword",
    "mixed",
    "moved",
    "clobbered",
    "partial",
    "wrong slot",
    "unknown",
    "other arch",
  ]
) {
  const width = mode === "byte" ? 8 : mode === "halfword" ? 16 : 32;
  const fn = new IRFunction("example", 0);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  const assign = (addr: number, dst: RegisterExpression, src: IRExpression) =>
    new IRInstruction(
      addr,
      addr + 2,
      IROpcode.Assign,
      [],
      new AssignExpression(dst, src),
    );
  fn.localVarFacts = [{
    name: "slot",
    kind: "local",
    source: "afvj",
    confidence: "high",
    storage: {
      kind: "stack",
      base: "sp",
      baseRole: "stack",
      offset: mode === "biased" ? 12 : 4,
      width,
    },
  }];
  const frame = mode === "biased" || mode === "unadjusted slot"
    ? new BinaryOpExpression(
      "+",
      new ConstantExpression(new IRConstant(8, 32)),
      reg("sp"),
    )
    : reg("sp");
  fn.addInstruction(assign(0, reg("r7"), frame), 0);
  if (mode === "moved" || mode === "clobbered") {
    fn.addInstruction(
      assign(2, reg(mode === "moved" ? "sp" : "r7"), reg("r3")),
      0,
    );
  }
  const ref = new IRMemoryRef(
    new IRRegister("r7", 32),
    4,
    undefined,
    1,
    mode === "partial" ? 16 : width,
  );
  const mem = new MemoryExpression(ref);
  const load = assign(
    4,
    reg("r0"),
    width < 32
      ? new BinaryOpExpression(
        "&",
        new ConstantExpression(new IRConstant(2 ** width - 1, 32)),
        mem,
      )
      : mode === "mixed"
      ? new BinaryOpExpression(
        "+",
        mem,
        new MemoryExpression(new IRMemoryRef(new IRRegister("r1", 32), 0)),
      )
      : mem,
  );
  if (mode !== "unknown") {
    load.variableAccess = {
      source: "afvxj" as const,
      reads: [mode === "wrong slot" ? "another" : "slot"],
      writes: [],
    };
  }
  fn.addInstruction(load, 4);
  fn.addEdge(0, 4);
  recoverArmStackAlias(fn, mode === "other arch" ? other : scalar32);
  assert(
    "frame alias " + mode,
    ref.base?.name ===
        (mode === "fixed" || mode === "biased" || width < 32 ? "sp" : "r7") &&
      ref.offset === (mode === "biased" ? 12 : 4),
  );
}

for (const mode of ["signed", "unsigned", "mismatch", "conditional", "other"]) {
  const signed = mode === "signed";
  const mnemonic = signed ? "sdiv" : "udiv";
  const divide = signed ? "32,r2,~,32,r1,~,~/,0xffffffff,&" : "r2,r1,/";
  const esil = (mode === "mismatch" ? "r1" : "r2") + ",!,?{,0,r0,=,}{," +
    divide + ",r0,=,}";
  const op: InstructionInfo = {
    addr: 0x1000,
    size: 4,
    mnemonic,
    opcode: mnemonic + " r0, r1, r2",
    type: "div",
    esil: mode === "conditional" ? "r3,?{," + esil + ",}" : esil,
  };
  const client = armClient(
    [op],
    "little",
    [],
    mode === "other" ? "other" : "arm",
    "pc",
  );
  const result = new IRBuilder(client).buildIRForFunctionAt(0x1000)?.entryBlock
    .instructions[0]?.expr;
  const src = result instanceof AssignExpression ? result.src : undefined;
  const q = src instanceof ConditionalExpression ? src.whenFalse : undefined;
  assert(
    "guarded word division " + mode,
    mode === "signed" || mode === "unsigned"
      ? q instanceof BinaryOpExpression && q.op === (signed ? "~/" : "/") &&
        q.integer?.bits === 32 && q.integer.signed === signed &&
        q.left.toString() === "r1" && q.right.toString() === "r2"
      : result instanceof ConditionalEffectExpression,
  );
}

for (
  const mode of [
    "mixed",
    "scratch",
    "incomplete",
    "narrow",
    "local",
    "other arch",
    "boundary",
    "typed",
    "no reuse",
  ]
) {
  const recovery = new CallArgRecovery(
    undefined,
    mode === "other arch" ? other : scalar32,
  );
  const slots = ["r0", "r1", "r2", "r3"];
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  const word = new MemoryExpression(
    new IRMemoryRef(
      new IRRegister("sp", 32),
      mode === "local" ? 4 : 0,
      undefined,
      1,
      mode === "narrow" ? 16 : 32,
    ),
  );
  const insts = [
    new AssignExpression(reg(mode === "incomplete" ? "r5" : "r2"), reg("r4")),
    new AssignExpression(word, reg(mode === "no reuse" ? "r5" : "r3")),
    new AssignExpression(reg("r3"), reg(mode === "scratch" ? "r2" : "r1")),
    new AssignExpression(reg("r1"), reg("r5")),
    new AssignExpression(reg("r0"), reg("r6")),
  ].map((e, i) => new IRInstruction(i, i + 1, IROpcode.Assign, [], e));
  insts.push(new IRInstruction(5, 6, IROpcode.Call, []));
  const result = recovery.armOutgoingWord(
    {
      insts,
      callIdx: 5,
      paramTypes: mode === "typed" ? ["int"] : undefined,
      mapExpr(e) {
        if (e !== word) throw Error("reused source");
        return new VarRefExpr([0, 1], "out");
      },
      mapOperand() {
        throw Error("unexpected operand");
      },
    },
    slots,
    new Map(
      insts.map((i) => [i.addr, mode === "boundary" && i.addr === 0 ? 0 : 1]),
    ),
  );
  assert("outgoing stack word " + mode, !!result === (mode === "mixed"));
}

{
  const push = new IRInstruction(0, 2, IROpcode.Assign, []);
  push.mnemonic = "push";
  const sp = new IRRegister("sp", 32);
  const sub = new IRInstruction(
    2,
    4,
    IROpcode.Sub,
    [],
    new AssignExpression(
      new RegisterExpression(sp),
      new BinaryOpExpression(
        "-",
        new RegisterExpression(sp),
        new ConstantExpression(new IRConstant(12, 32)),
      ),
    ),
  );
  const slots = [push, sub];
  const ref = new IRMemoryRef(sp, 8);
  assert(
    "entry push at a local displacement precedes its allocation",
    beforeArmAllocation(scalar32, slots, push, ref),
  );
  assert(
    "save offset outside allocation",
    !beforeArmAllocation(scalar32, slots, push, new IRMemoryRef(sp, 12)),
  );
  assert(
    "push with no separate allocation",
    !beforeArmAllocation(scalar32, [push], push, ref),
  );
  assert(
    "ordinary local access after setup",
    !beforeArmAllocation(scalar32, slots, sub, ref),
  );
  push.expr = sub.expr;
  const edge = new IRMemoryRef(sp, 8);
  const small = new IRInstruction(
    2,
    4,
    IROpcode.Sub,
    [],
    new AssignExpression(
      new RegisterExpression(sp),
      new BinaryOpExpression(
        "-",
        new RegisterExpression(sp),
        new ConstantExpression(new IRConstant(8, 32)),
      ),
    ),
  );
  assert(
    "register save at the end of the later allocation",
    beforeArmAllocation(scalar32, [push, small], push, edge),
  );
  assert(
    "beyond the saved register area",
    !beforeArmAllocation(
      scalar32,
      [push, small],
      push,
      new IRMemoryRef(sp, 12),
    ),
  );
}

for (
  const mode of [
    "saved",
    "wrong order",
    "link",
    "fixed",
    "different address",
    "scratch",
    "conditional",
  ]
) {
  const slots = ["r0", "r1", "r2", "r3"];
  const saved = mode === "wrong order"
    ? ["r2", "r1", "r3"]
    : mode === "link"
    ? ["r2", "r3", "lr"]
    : slots.slice(1);
  const r2 = {
    getOpsAt: () => [{
      addr: mode === "different address" ? 50 : 40,
      type: "push",
      cond: mode === "conditional" ? "ne" : "al",
      opex: { operands: saved.map((value) => ({ type: "reg", value })) },
    }],
    getCallableSignature: () => ({
      args: [{ type: "int" }],
      reflowExactSignature: mode === "fixed",
    }),
  } as unknown as Radare2Interface;
  const recovery = new CallArgRecovery(r2, scalar32);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  const word = new MemoryExpression(
    new IRMemoryRef(new IRRegister("sp", 32), 0, undefined, 1, 32),
  );
  const insts = [
    new AssignExpression(word, reg("r0")),
    ...slots.map((dst, i) =>
      new AssignExpression(
        reg(dst),
        reg(mode === "scratch" && i === 0 ? "r2" : "r" + (4 + i)),
      )
    ),
  ].map((e, i) => new IRInstruction(i, i + 1, IROpcode.Assign, [], e));
  const call = new IRInstruction(5, 6, IROpcode.Call, []);
  call.callTarget = "notify";
  insts.push(call);
  const result = recovery.armOutgoingWord(
    {
      insts,
      callIdx: 5,
      paramTypes: ["int"],
      mapExpr(e) {
        if (e !== word) throw Error("reused source");
        return new VarRefExpr([0, 1], "out");
      },
      mapOperand() {
        throw Error("unexpected operand");
      },
    },
    slots,
    undefined,
    40,
  );
  assert("AAPCS saved argument bank " + mode, !!result === (mode === "saved"));
}

for (
  const mode of [
    "register",
    "zero",
    "immediate",
    "narrow",
    "carry",
    "other flag",
    "shifted",
  ]
) {
  const b = mode === "zero"
    ? "0"
    : mode === "immediate"
    ? "0xffffffff"
    : mode === "shifted"
    ? "1,r2,<<"
    : "r2";
  const flag = mode === "other flag" ? "cf" : "zf";
  const mask = mode === "narrow" ? "0xffff" : "0xffffffff";
  const esil = [
    mode === "carry" ? "cf" : "1",
    b,
    "0xffffffff,&,0xffffffff,^,+,r1,0xffffffff,&,+",
    mask,
    "&,!",
    flag,
    ":=",
  ].join(",");
  const client = armClient(
    [{ addr: 0x1000, size: 4, type: "sub", opcode: "subs r0, r1, r2", esil }],
    "little",
    [],
    "arm",
    "pc",
  );
  const effect = new IRBuilder(client).buildIRForFunctionAt(0x1000)?.entryBlock
    .instructions[0]?.expr;
  if (!(effect instanceof AssignExpression)) throw Error(mode);
  const original = parser.liftAll(esil).effects[0] as AssignExpression;
  const normalized = effect.src instanceof BinaryOpExpression &&
    effect.src.op === "==" && effect.src.integer?.bits === 32;
  assert(
    "ARM subtraction zero predicate " + mode,
    normalized === ["register", "zero", "immediate"].includes(mode),
  );
  if (!normalized) continue;
  const values = [0n, 1n, 0x7fffffffn, 0x80000000n, 0xfffffffen, 0xffffffffn];
  for (const r1 of values) {
    for (const r2 of values) {
      const regs = { r1, r2 };
      if (
        evaluate(original.src, regs) !== evaluate(effect.src, regs)
      ) throw Error(mode + " " + r1 + " " + r2);
    }
  }
}
