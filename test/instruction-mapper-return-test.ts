// Return recovery must distinguish the primary ABI result from secondary
// result words, while still allowing an injected language ABI to combine a
// genuine multi-register value.

import {
  AssignmentNode,
  ConditionalExpr,
  ConstExpr,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { combineSwiftSmallStringReturn } from "../src/semantics/SwiftABI.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "A2", reg: "x2" },
    { role_str: "A3", reg: "x3" },
    { role_str: "A4", reg: "x4" },
    { role_str: "A5", reg: "x5" },
    { role_str: "R0", reg: "x0" },
    { role_str: "R1", reg: "x1" },
    { role_str: "F0", reg: "d0" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64 },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { name: "x2", size: 64, offset: 128 },
    { name: "w2", size: 32, offset: 128, parent: "x2" },
    { name: "x3", size: 64, offset: 192 },
    { name: "w3", size: 32, offset: 192, parent: "x3" },
    { name: "x4", size: 64, offset: 256 },
    { name: "w4", size: 32, offset: 256, parent: "x4" },
    { name: "x5", size: 64, offset: 320 },
    { name: "w5", size: 32, offset: 320, parent: "x5" },
    { type_str: "fpu", name: "s0", size: 32, offset: 384 },
    { type_str: "fpu", name: "d0", size: 64, offset: 384 },
    { name: "x8", size: 64, offset: 512 },
    { name: "w8", size: 32, offset: 512, parent: "x8" },
    { name: "x9", size: 64, offset: 576 },
    { name: "w9", size: 32, offset: 576, parent: "x9" },
    { name: "x10", size: 64, offset: 640 },
    { name: "w10", size: 32, offset: 640, parent: "x10" },
  ],
};

const r2 = { getRegisterProfile: () => arm64Profile } as any;

function constant(value: number | bigint): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, 64));
}

function assign(
  addr: number,
  register: string,
  value: number | bigint,
): IRInstruction {
  const bits = register.startsWith("w") ? 32 : 64;
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(register, bits)),
      constant(value),
    ),
    undefined,
    "mov",
  );
}

function compare(addr: number, register: string, value: number): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Cmp,
    [new IRRegister(register, 64), new IRConstant(value, 64)],
    undefined,
    undefined,
    "cmp",
  );
}

function select(
  addr: number,
  dst: string,
  whenTrue: string,
  whenFalse: string,
  condition: string,
): IRInstruction {
  const inst = new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Cmov,
    [
      new IRRegister(dst, 64),
      new IRRegister(whenTrue, 64),
      new IRRegister(whenFalse, 64),
    ],
    undefined,
    undefined,
    "csel",
  );
  (inst as any).condCode = condition;
  return inst;
}

function blockWith(...instructions: IRInstruction[]): IRBasicBlock {
  const block = new IRBasicBlock(instructions[0]?.addr ?? 0);
  for (const instruction of instructions) block.addInstruction(instruction);
  return block;
}

function mapperFor(
  instructions: IRInstruction[],
  multiRegisterReturn?: {
    registerCount: number;
    combine: typeof combineSwiftSmallStringReturn;
  },
  parameters: Array<{
    name: string;
    type?: TypeInfo;
    storage?: string;
    ref?: string;
  }> = [{ name: "arg1" }],
  currentFunctionReturnStorage?: string,
): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
    arch: callArgRecovery.archModel(),
    currentFunctionParams: parameters,
  });
  return new InstructionMapper({
    r2,
    currentInsts: instructions,
    exprMapper,
    callArgRecovery,
    currentFunctionParams: parameters,
    multiRegisterReturn,
    currentFunctionReturnStorage,
  });
}

// Source-order parameter indexes diverge from GPR indexes once an AArch64
// scalar FP parameter enters the independent SIMD bank. A later w5 compare
// must still name the parameter explicitly stored in x5.
{
  const cmp = compare(0x1800, "w5", 1);
  const csel = select(0x1804, "x8", "x9", "x10", "eq");
  const parameters = [
    { name: "env", storage: "x0" },
    { name: "receiver", storage: "x1" },
    { name: "wide1", storage: "x2" },
    { name: "wide2", storage: "x3" },
    { name: "count", storage: "x4" },
    { name: "ratio", storage: "s0" },
    { name: "enabled", storage: "x5" },
  ];
  const result = mapperFor([cmp, csel], undefined, parameters).mapInstruction(
    csel,
  ) as AssignmentNode;
  assert(
    "conditional moves resolve mixed-ABI parameters by explicit storage",
    result.value instanceof ConditionalExpr &&
      result.value.condition.toString() === "(enabled == 1)",
  );
}

// A scalar function still has R1 in the architecture profile. The assignment
// to R1 is nearer to ret, but it is not the scalar return value.
{
  const r0 = assign(0x1000, "x0", 7);
  const r1 = assign(0x1004, "x1", 99);
  const ret = new IRInstruction(0x1008, 0x100c, IROpcode.Ret);
  const block = blockWith(r0, r1, ret);
  const result = mapperFor(block.instructions).mapInstruction(
    ret,
    block,
    2,
  ) as ReturnNode;
  assert(
    "scalar return recovery prefers R0 over nearer R1",
    result.expr instanceof ConstExpr && result.expr.value === 7,
  );
}

// The enclosing function's FP return storage is separate from the ordinary
// scalar call-result bank. A nearer x0 value must not hide the s0 definition.
{
  const fpResult = assign(0x1080, "s0", 7);
  const integerResult = assign(0x1084, "x0", 99);
  const ret = new IRInstruction(0x1088, 0x108c, IROpcode.Ret);
  const block = blockWith(fpResult, integerResult, ret);
  const result = mapperFor(
    block.instructions,
    undefined,
    [{ name: "arg1" }],
    "s0",
  ).mapInstruction(ret, block, 2) as ReturnNode;
  assert(
    "scalar return recovery honors the enclosing function's FP storage",
    result.expr instanceof ConstExpr && result.expr.value === 7,
  );
}

// A conditional write is still a definition when its condition cannot be
// recovered. Do not scan through it and resurrect the stale earlier R0 value.
{
  const oldR0 = assign(0x1100, "x0", 7);
  const unresolved = select(0x1104, "x0", "x8", "x9", "eq");
  const ret = new IRInstruction(0x1108, 0x110c, IROpcode.Ret);
  const block = blockWith(oldR0, unresolved, ret);
  const result = mapperFor(block.instructions).mapInstruction(
    ret,
    block,
    2,
  ) as ReturnNode;
  assert(
    "an unresolved conditional write blocks stale return recovery",
    result.expr === undefined,
  );
}

function packed(text: string): bigint {
  let value = 0n;
  for (let index = 0; index < text.length; index++) {
    value |= BigInt(text.charCodeAt(index)) << BigInt(index * 8);
  }
  return value;
}

function smallString(text: string): [bigint, bigint] {
  const payload = packed(text.slice(0, 8));
  const tail = packed(text.slice(8));
  const tagged = (BigInt(0xe0 | text.length) << 56n) | tail;
  const signedTag = tagged >= (1n << 63n) ? tagged - (1n << 64n) : tagged;
  return [payload, signedTag];
}

// swiftc emits two parallel csel trees for String: x0 selects the packed
// payload and x1 selects its discriminator. The payload definitions use W
// registers here, matching the real classify fixture and exercising aliases.
{
  const [bigData, bigTag] = smallString("big");
  const [smallData, smallTag] = smallString("small");
  const [zeroData, zeroTag] = smallString("zero");
  const instructions = [
    assign(0x2000, "w8", bigData),
    assign(0x2004, "x9", smallData),
    compare(0x2008, "x0", 10),
    select(0x200c, "x8", "x9", "x8", "lo"),
    assign(0x2010, "x9", bigTag),
    assign(0x2014, "x10", smallTag),
    select(0x2018, "x9", "x10", "x9", "lo"),
    assign(0x201c, "w10", zeroData),
    compare(0x2020, "x0", 0),
    select(0x2024, "x0", "x10", "x8", "eq"),
    assign(0x2028, "x8", zeroTag),
    select(0x202c, "x1", "x8", "x9", "eq"),
    new IRInstruction(0x2030, 0x2034, IROpcode.Ret),
  ];
  const block = blockWith(...instructions);
  const ret = instructions[instructions.length - 1];
  const result = mapperFor(instructions, {
    registerCount: 2,
    combine: combineSwiftSmallStringReturn,
  }).mapInstruction(ret, block, instructions.length - 1) as ReturnNode;
  const outer = result.expr as ConditionalExpr;
  const rangeChoice = outer?.whenFalse as ConditionalExpr;

  assert(
    "paired csel return recovers all Swift String alternatives",
    outer instanceof ConditionalExpr &&
      outer.condition.toString() === "(arg1 == 0)" &&
      outer.whenTrue instanceof ConstExpr && outer.whenTrue.value === "zero" &&
      rangeChoice instanceof ConditionalExpr &&
      rangeChoice.condition.toString().includes("arg1 < 10") &&
      rangeChoice.whenTrue instanceof ConstExpr &&
      rangeChoice.whenTrue.value === "small" &&
      rangeChoice.whenFalse instanceof ConstExpr &&
      rangeChoice.whenFalse.value === "big",
  );
  assert(
    "paired csel return has the source-level Swift String type",
    result.expr?.typeInfo?.name === "String" &&
      result.expr.typeInfo.size === 128,
  );
}

console.log("instruction-mapper-return: all assertions passed");
