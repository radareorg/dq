// Independent ARM32/Thumb lifting examples, without firmware input.
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  IRExpression,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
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
for (
  const address of [
    "r0,r1,+,r2,+", // cannot be represented by one base and one index
    "r1,r0,-", // a subtractive register term must not be lost
    "r0,2,*,r1,4,*,+", // two scaled indices
  ]
) {
  const lifted = parser.liftAll(`${address},[4],r3,=`);
  assert(
    `unsupported address is quarantined instead of becoming *(0): ${address}`,
    !lifted.complete && lifted.effects[0] instanceof UnknownEffectExpression,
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
const borrowValue = (borrow.effects[0] as AssignExpression).src as any;
assert(
  "borrow compares unsigned ARM32 operands",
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
function literalLoad(order: "little" | "big" | undefined, bytes: number[]) {
  const ops = [{
    addr: 0x1000,
    size: 4,
    bytes: "08009fe5",
    opcode: "ldr r0, [pc, 8]",
    type: "load",
    ptr: 0x1010,
    esil: "8,0x1008,+,0xffffffff,&,[4],r0,=",
    opex: { operands: [{ type: "mem", base: "pc", disp: 8 }] },
  }];
  const r2: any = {
    analyzeAll() {},
    getRegisterProfile: () => profile,
    getFunctions: () => [{ name: "literal", addr: 0x1000, size: 4 }],
    getFunctionCFG: () => ({ blocks: [{ addr: 0x1000, ops, succs: [] }] }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getByteOrder: () => order,
    readBytes: (address: number, size: number) =>
      address === 0x1010 && size === 4 ? bytes : [],
  };
  const ir = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  return ([...ir.basicBlocks.values()][0].instructions[0]
    .expr as AssignExpression).src;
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
