// Return recovery must distinguish the primary ABI result from secondary
// result words, while still allowing an injected language ABI to combine a
// genuine multi-register value.

import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  GotoNode,
  IfNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
  UnknownValueExpression,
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

for (const knownTarget of [true, false]) {
  const target = new BinaryOpExpression(
    "+",
    new RegisterExpression(new IRRegister("pc", 64)),
    new BinaryOpExpression(
      "-",
      new ConstantExpression(new IRConstant(0, 64)),
      new ConstantExpression(new IRConstant(57, 64)),
    ),
  );
  const branch = new IRInstruction(
    0x7000,
    0x7004,
    IROpcode.CJmp,
    [],
    new ConditionalEffectExpression(
      new BinaryOpExpression(
        "!=",
        new RegisterExpression(new IRRegister("x0", 64)),
        new ConstantExpression(new IRConstant(0, 64)),
      ),
      [
        new AssignExpression(
          new RegisterExpression(new IRRegister("pc", 64)),
          target,
        ),
      ],
    ),
    undefined,
    "bbsi",
  );
  if (knownTarget) branch.jump = 0x6fcb;
  const mapped = mapperFor([branch]).mapInstruction(branch);
  assert(
    `relative PC transfer retains its predicate (decoded target=${knownTarget})`,
    mapped instanceof IfNode,
  );
  if (knownTarget) {
    assert(
      "decoded direct target becomes a conditional goto",
      mapped instanceof IfNode &&
        mapped.thenBlock.statements[0] instanceof GotoNode &&
        mapped.thenBlock.statements[0].target === 0x6fcb,
    );
  }
}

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
  instructionBlocks?: Map<number, number>,
  basicBlocks?: Map<number, IRBasicBlock>,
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
    instructionBlocks,
    basicBlocks,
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

{
  const producer = assign(0x1000, "x0", 1);
  (producer.expr as AssignExpression).src = new BinaryOpExpression(
    "+",
    new UnknownValueExpression("missing operand", 0x1000),
    constant(1),
  );
  const ret = new IRInstruction(0x1004, 0x1008, IROpcode.Ret);
  const block = blockWith(producer, ret);
  const result = mapperFor(block.instructions).mapInstruction(
    ret,
    block,
    1,
  ) as ReturnNode;
  assert(
    "unknown operands are evaluated only at their producer",
    result.expr?.toString() === "x0",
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

{
  const ret = new IRInstruction(0x20a0, 0x20a4, IROpcode.Ret);
  const prefix = Array.from(
    { length: 32 },
    (_, i) => new IRInstruction(0x2004 + i * 4, 0x2008 + i * 4, IROpcode.Nop),
  );
  const block = blockWith(assign(0x2000, "x0", 7), ...prefix, ret);
  const result = mapperFor(block.instructions).mapInstruction(
    ret,
    block,
    block.instructions.length - 1,
  ) as ReturnNode;
  assert(
    "return recovery reaches a distant definition in a straight-line block",
    result.expr instanceof ConstExpr && result.expr.value === 7,
  );
}
{
  const result = (memory: boolean, preserved: string[]) => {
    const set = assign(0x1080, "x0", 0);
    const source = new IRRegister("x8", 64);
    set.expr = new AssignExpression(
      new RegisterExpression(new IRRegister("x0", 64)),
      memory
        ? new MemoryExpression(new IRMemoryRef(source, 0, undefined, 1, 64))
        : new RegisterExpression(source),
    );
    const call = new IRInstruction(0x1084, 0x1088, IROpcode.Call);
    call.callStorage = { argumentRegisters: [], preservedRegisters: preserved };
    const ret = new IRInstruction(0x1088, 0x108c, IROpcode.Ret);
    const block = blockWith(set, call, ret);
    return (mapperFor(block.instructions).mapInstruction(
      ret,
      block,
      2,
    ) as ReturnNode).expr?.toString();
  };
  assert(
    "preserving the result does not preserve a copied input",
    result(false, ["x0"]) === "x0",
  );
  assert(
    "preserving the address does not preserve its contents",
    result(true, ["x0", "x8"]) === "x0",
  );
  assert(
    "a preserved input remains available",
    result(false, ["x0", "x8"]) === "x8",
  );
}
// Three-operand subtraction is a zero idiom only when both sources match.
{
  const sub = new IRInstruction(
    0x1040,
    0x1044,
    IROpcode.Sub,
    [
      new IRRegister("x0", 64),
      new IRRegister("x0", 64),
      new IRRegister("x1", 64),
    ],
    new AssignExpression(
      new RegisterExpression(new IRRegister("x0", 64)),
      new BinaryOpExpression("-", constant(9), constant(4)),
    ),
    undefined,
    "sub",
  );
  const ret = new IRInstruction(0x1044, 0x1048, IROpcode.Ret);
  const block = blockWith(sub, ret);
  const result = mapperFor(block.instructions).mapInstruction(
    ret,
    block,
    1,
  ) as ReturnNode;
  assert(
    "ARM64 subtraction compares both source operands before recognizing zero",
    result.expr instanceof BinaryExpr && result.expr.toString() === "(9 - 4)",
  );
}

// The display operands can omit a shift or describe only one of several writes.
{
  const operands = ["x0", "x1", "x1"].map((name) => new IRRegister(name, 64));
  const ret = new IRInstruction(0x1054, 0x1058, IROpcode.Ret);
  const read = () => new RegisterExpression(operands[1]);
  const shifted = new BinaryOpExpression(
    "^",
    read(),
    new BinaryOpExpression("<<", read(), constant(1)),
  );
  const write = new AssignExpression(
    new RegisterExpression(operands[0]),
    shifted,
  );
  const op = new IRInstruction(
    0x1050,
    ret.addr,
    IROpcode.Xor,
    operands,
    write,
    undefined,
    "eor",
  );
  const block = blockWith(op, ret);
  const returned = () =>
    (mapperFor(block.instructions).mapInstruction(ret, block, 1) as ReturnNode)
      .expr;
  assert(
    "a shifted source is a different value",
    returned() instanceof BinaryExpr,
  );
  op.expr = assign(op.addr, "x0", 37).expr!;
  op.exprs = [write, op.expr];
  const last = returned();
  assert(
    "the last write wins over matching display operands",
    last instanceof ConstExpr && last.value === 37,
  );
}

{
  const ops = [
    { opcode: "eor x0, x1, x1", esil: "x1,x1,^,x0,=,37,x2,=" },
    { opcode: "sub w0, w1, w1", esil: "w1,w1,-,w0,=,w0,x0,=" },
    { opcode: "xor x0, x0", esil: "x0,x0,^=" },
    { opcode: "xor byte0, byte0", esil: "byte0,byte0,^=" },
    { opcode: "eor x0, x1, x1, lsl 1", esil: "1,x1,<<,x1,^,x0,=" },
  ].map((op, i) => ({ ...op, addr: 0x1000 + 4 * i, size: 4 }));
  const size = 4 * ops.length;
  const fn = new IRBuilder({
    ...r2,
    getRegisterProfile: () => ({
      ...arm64Profile,
      reg_info: [...arm64Profile.reg_info, {
        name: "byte0",
        size: 8,
        offset: 0,
        parent: "x0",
      }],
    }),
    getFunctions: () => [{ addr: 0x1000, name: "writes", size }],
    getFunctionSignature: () => null,
    getFunctionCFG: () => ({
      blocks: [{ addr: 0x1000, size, succs: [], ops }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  }).buildIRForFunctionAt(0x1000)!;
  const instructions = fn.basicBlocks.get(fn.addr)!.instructions;
  for (const [index, bits] of [64, 32, 64, 8].entries()) {
    const inst = instructions[index];
    const effect = inst.exprs?.[0] ?? inst.expr;
    assert(
      ops[index].opcode + " produces a sized zero before optimization",
      effect instanceof AssignExpression &&
        effect.src instanceof ConstantExpression &&
        effect.src.constant.value === 0 && effect.src.constant.size === bits,
    );
  }
  const last = instructions[0].expr;
  assert(
    "other effects survive cancellation",
    last instanceof AssignExpression &&
      last.src instanceof ConstantExpression && last.src.constant.value === 37,
  );
  const shifted = instructions[4].expr;
  assert(
    "a shift survives lifting",
    shifted instanceof AssignExpression &&
      shifted.src instanceof BinaryOpExpression,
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

// A Bool test can precede both halves of a String select by many mov/movk
// instructions, and the first select overwrites the test's physical input.
{
  const test = compare(0x4000, "w0", 1);
  test.mnemonic = "tst";
  test.setsFlags = true;
  const loads = Array.from(
    { length: 20 },
    (_, i) => assign(0x4004 + i * 4, "x8", i),
  );
  const yes = assign(0x4054, "x9", 1);
  const no = assign(0x4058, "x10", 2);
  const first = select(0x405c, "x0", "x9", "x10", "ne");
  const second = select(0x4060, "x1", "x9", "x10", "eq");
  const insts = [test, ...loads, yes, no, first, second];
  const parameters = [{
    name: "flag",
    storage: "x0",
    type: new TypeInfo("Bool", 8),
  }];
  const mapper = mapperFor(insts, undefined, parameters);
  const result = mapper.mapInstruction(first) as AssignmentNode | undefined;
  assert(
    "distant tst preserves Bool select polarity",
    result?.value instanceof ConditionalExpr &&
      result.value.condition.toString() === "(flag == 1)",
  );
  const other = mapper.mapInstruction(second) as AssignmentNode | undefined;
  assert(
    "second select keeps the original Bool after x0 is overwritten",
    other?.value instanceof ConditionalExpr &&
      other.value.condition.toString() === "(flag == 0)",
  );
}

// Condition provenance is semantic, rather than an arbitrary lookback window.
{
  const condition = (
    insts: IRInstruction[],
    blocks?: Map<number, number>,
    parameters: Array<{ name: string; storage?: string; type?: TypeInfo }> = [{
      name: "arg1",
    }],
  ) => {
    const mapped = mapperFor(insts, undefined, parameters, undefined, blocks)
      .mapInstruction(insts[insts.length - 1]);
    return mapped instanceof AssignmentNode &&
        mapped.value instanceof ConditionalExpr
      ? mapped.value.condition
      : undefined;
  };
  const cmp = compare(0x5000, "x0", 7);
  const literals = Array.from(
    { length: 24 },
    (_, i) => assign(0x5004 + i * 4, "x8", i),
  );
  const csel = select(0x5100, "x9", "x8", "x10", "lt");
  assert(
    "distant cmp survives harmless literal materialization",
    condition([cmp, ...literals, csel])?.toString() === "(arg1 < 7)",
  );

  const flagClobber = assign(0x5080, "x8", 9);
  flagClobber.setsFlags = true;
  const unknown = new IRInstruction(
    0x5080,
    0x5084,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression("opaque"),
  );
  const partial = assign(0x5080, "x8", 9);
  partial.unlifted = ["opaque"];
  const flagWrite = assign(0x5080, "zf", 0);
  const nestedFlags = new IRInstruction(
    0x5080,
    0x5084,
    IROpcode.Cmov,
    [],
    new ConditionalEffectExpression(constant(1), [flagWrite.expr!], []),
  );
  const store = new IRInstruction(
    0x5080,
    0x5084,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(new IRRegister("x8", 64), 0, undefined, 1, 64),
      ),
      constant(0),
    ),
  );
  for (
    const [name, barrier] of [
      ["unmodelled flag setter", flagClobber],
      ["explicit flag write", flagWrite],
      ["conditional flag write", nestedFlags],
      ["call", new IRInstruction(0x5080, 0x5084, IROpcode.Call)],
      ["jump", new IRInstruction(0x5080, 0x5084, IROpcode.Jmp)],
      ["conditional jump", new IRInstruction(0x5080, 0x5084, IROpcode.CJmp)],
      ["return", new IRInstruction(0x5080, 0x5084, IROpcode.Ret)],
      ["unknown effect", unknown],
      ["incomplete lift", partial],
      ["memory store", store],
    ] as const
  ) {
    assert(
      `condition scan stops at ${name}`,
      condition([cmp, ...literals, barrier, csel]) === undefined,
    );
  }
  const blockMap = new Map([[cmp.addr, 1], [csel.addr, 2]]);
  assert(
    "condition scan does not cross a basic-block boundary without an explicit jump",
    condition([cmp, csel], blockMap) === undefined,
  );

  const nearest = compare(0x5080, "x1", 4);
  const equalSelect = select(0x5100, "x9", "x8", "x10", "eq");
  assert(
    "the nearest compare replaces older flag provenance",
    condition([cmp, nearest, equalSelect])?.toString() === "(x1 == 4)",
  );

  const temporaryCmp = compare(0x5000, "x8", 7);
  const overwrite = assign(0x5080, "w8", 99);
  assert(
    "rewritten aliased compare operand is not read with its new value",
    condition([temporaryCmp, overwrite, csel]) === undefined,
  );
  const multi = assign(0x5080, "x9", 0);
  multi.exprs = [overwrite.expr!, multi.expr!];
  assert(
    "operand clobbers in any instruction effect block condition reuse",
    condition([temporaryCmp, multi, csel]) === undefined,
  );
  const registerCmp = compare(0x5000, "x8", 7);
  registerCmp.operands[1] = new IRRegister("x9", 64);
  assert(
    "rewritten right compare operand is rejected",
    condition([registerCmp, assign(0x5080, "w9", 9), csel]) === undefined,
  );

  const test = compare(0x5080, "x8", 3);
  test.mnemonic = "tst";
  assert(
    "integer bit tests compare the AND result with zero",
    condition([test, equalSelect])?.toString() === "((x8 & 3) == 0)",
  );
  assert(
    "unsupported nearest bit-test condition cannot fall back to an older cmp",
    condition([cmp, test, csel]) === undefined,
  );

  const boolTest = compare(0x5080, "w0", 1);
  boolTest.mnemonic = "tst";
  const params = [{
    name: "flag",
    type: new TypeInfo("Bool", 8),
    storage: "x0",
  }];
  const rewrittenInput = condition(
    [assign(0x5000, "x0", 2), boolTest, equalSelect],
    undefined,
    params,
  );
  assert(
    "an overwritten parameter register is not the original Bool",
    rewrittenInput instanceof BinaryExpr &&
      rewrittenInput.toString() === "((w0 & 1) == 0)",
  );
}

{
  for (const mnemonic of ["cmn", "teq", "ccmp"]) {
    const flags = compare(0x6000, "x8", 3);
    flags.mnemonic = mnemonic;
    flags.expr = new AssignExpression(
      new RegisterExpression(new IRRegister("x10", 64)),
      constant(1),
    );
    const choice = select(0x6004, "x9", "x8", "x10", "eq");
    assert(
      `unsupported ${mnemonic} flag producer is not a subtraction comparison`,
      mapperFor([compare(0x5ff0, "x0", 0), flags, choice]).mapInstruction(
        choice,
      ) === undefined,
    );
  }
  const test = compare(0x6000, "w0", 1);
  test.mnemonic = "tst";
  const choice = select(0x6004, "x8", "x9", "x10", "eq");
  const write = assign(0x6008, "x0", 0);
  const backedge = new IRInstruction(0x600c, 0x6010, IROpcode.Jmp, [
    new IRConstant(0x6000, 64),
  ]);
  const insts = [test, choice, write, backedge];
  const header = blockWith(...insts);
  header.predecessors.add(header);
  const blocks = new Map([[header.addr, header]]);
  const instructionBlocks = new Map(
    insts.map((inst) => [inst.addr, header.addr]),
  );
  const parameters = [{
    name: "flag",
    storage: "x0",
    type: new TypeInfo("Bool", 8),
  }];
  const mapper = mapperFor(
    insts,
    undefined,
    parameters,
    undefined,
    instructionBlocks,
    blocks,
  );
  const mapped = mapper.mapInstruction(choice) as AssignmentNode;
  assert(
    "a loop header does not treat rewritten incoming storage as the original Bool",
    mapped.value instanceof ConditionalExpr &&
      mapped.value.condition.toString() === "((w0 & 1) == 0)",
  );
  const standalone = mapperFor(insts, undefined, parameters).mapInstruction(
    choice,
  ) as AssignmentNode;
  assert(
    "without CFG facts a future backedge prevents original-parameter substitution",
    standalone.value instanceof ConditionalExpr &&
      standalone.value.condition.toString() === "((w0 & 1) == 0)",
  );
}

console.log("instruction-mapper-return: all assertions passed");

// A conditional select must use the sampled value of an arm whose inputs changed.
{
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 64));
  const sum = assign(0xa000, "x8", 0);
  sum.expr = new AssignExpression(
    reg("x8"),
    new BinaryOpExpression("+", reg("x9"), reg("x10")),
  );
  const difference = assign(0xa004, "x9", 0);
  difference.expr = new AssignExpression(
    reg("x9"),
    new BinaryOpExpression("-", reg("x9"), reg("x10")),
  );
  const cmp = compare(0xa008, "x10", 0);
  const choice = select(0xa00c, "x9", "x8", "x9", "eq");
  const selected = mapperFor([sum, difference, cmp, choice]).mapInstruction(
    choice,
  ) as AssignmentNode;
  assert(
    "conditional moves retain sampled arms instead of replaying stale or self-updating inputs",
    selected.value instanceof ConditionalExpr &&
      selected.value.whenTrue.toString() === "x8" &&
      selected.value.whenFalse.toString() === "x9",
  );
}

for (
  const value of [
    new MemoryExpression(new IRMemoryRef(new IRRegister("x8", 64), 0)),
    new BinaryOpExpression(
      "+",
      new RegisterExpression(
        Object.assign(new IRRegister("x8", 64), { readAt: 0x8100 }),
      ),
      new ConstantExpression(new IRConstant(1, 64)),
    ),
    new ConstantExpression(new IRConstant(42, 64)),
  ]
) {
  const ret = new IRInstruction(0x8200, 0x8204, IROpcode.Ret);
  const block = blockWith(ret);
  const mapper = mapperFor([ret]);
  mapper.updateContext({
    argSnapshots: new Map([[ret.addr, {
      regs: new Map([["x0", value]]),
      mem: new Map(),
    }]]),
  });
  const result = mapper.mapInstruction(ret, block, 0) as ReturnNode;
  assert(
    "cross-block return only replays immutable values: " + value,
    result.expr?.toString() ===
      (value instanceof ConstantExpression ? "42" : "x0"),
  );
}
