// test/condition-recovery-test.ts
// Focused tests for normalized condition facts.

import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  ConditionRecovery,
  flagInput,
  integerComparison,
} from "../src/analysis/ConditionRecovery.ts";
import { SavedComparisons } from "../src/analysis/SavedComparisons.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  IfNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string): IRRegister {
  return new IRRegister(name, 64);
}

{
  const word = new IRRegister("w0", 32);
  const a = new VarRefExpr([0, 4], "a", TypeInfo.integer(64));
  const b = new VarRefExpr([0, 4], "b", TypeInfo.integer(64));
  const generator = new CCodeGenerator();
  for (
    const [code, type] of [
      ["gt", "int32_t"],
      ["hi", "uint32_t"],
      ["b.gt", "int32_t"],
      ["nle", "int32_t"],
      ["nbe", "uint32_t"],
    ]
  ) {
    const test = integerComparison([0, 4], code, word, a, b)!;
    assert(
      "compact C preserves " + code + " at W width",
      generator.generateExpression(test, 0) === `((${type})a > (${type})b)`,
    );
  }
  const sign = integerComparison([0, 4], "js", word, a, b)!;
  assert(
    "a sign test reads the wrapped difference, not the operand order",
    sign.op === "<" && sign.integer?.signed === true &&
      sign.left instanceof BinaryExpr && sign.left.op === "-" &&
      sign.left.integer?.bits === 32 &&
      (sign.right as ConstExpr).value === 0,
  );
  const min = integerComparison(
    [0, 4],
    "ge",
    word,
    a,
    new ConstExpr([0, 4], -2147483648),
    "strict",
  );
  assert(
    "the minimum signed bound has no predecessor",
    min?.op === BinaryOperator.Ge,
  );
  const bound = new ConstExpr([0, 4], 8);
  const strict = integerComparison([0, 4], "ge", word, a, bound, "strict");
  assert(
    "rendering a strict bound leaves the producer's literal intact",
    strict?.op === BinaryOperator.Gt && strict.right instanceof ConstExpr &&
      strict.right.value === 7 && bound.value === 8,
  );
}

const cmp = new IRInstruction(0x1000, 0x1004, IROpcode.Cmp, [
  reg("x0"),
  new IRConstant(2, 64),
]);
const branch = new IRInstruction(0x1004, 0x1008, IROpcode.CJmp, [
  new IRConstant(0x1010, 64),
]);
branch.condCode = "lt";
branch.jump = 0x1010;
branch.fail = 0x1008;

function mapOperand(op: IROperand) {
  if (op instanceof IRMemoryRef) {
    return new VarRefExpr([0, 0], op.offset === 0xc ? "i" : "count");
  }
  if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
  const name = op instanceof IRRegister && op.name === "x0"
    ? "argc"
    : String(op);
  return new VarRefExpr([0, 0], name);
}
const recovery = new ConditionRecovery([cmp, branch], mapOperand);

{
  const test = new IRInstruction(4, 8, IROpcode.CJmp, [
    new IRConstant(12, 32),
    reg("predicate"),
  ]);
  assert(
    "a compare operand cannot supply a missing target",
    recovery.branchTarget(test) === undefined,
  );
  test.jump = 0;
  test.fail = 0;
  assert(
    "explicit zero targets survive condition recovery",
    recovery.branchTarget(test) === 0 &&
      recovery.fallthroughTarget(test, cmp) === 0,
  );
  test.jump = undefined;
  test.operands = [new IRConstant(9007199254740993n, 64)];
  assert(
    "a rounded literal cannot redirect a branch",
    recovery.branchTarget(test) === undefined,
  );
}

const fact = recovery.branchFactAt(1);
assert("branch fact is recovered", fact !== undefined);
assert(
  "branch fact preserves taken target",
  fact?.trueTarget === 0x1010,
);
assert(
  "branch fact preserves fallthrough target",
  fact?.falseTarget === 0x1008,
);
assert(
  "branch condition uses compare operands and branch code",
  fact?.condition.toString() === "(argc < 2)",
);

const inverted = fact
  ? ConditionRecovery.invertCondition(fact.condition)
  : undefined;
assert(
  "inverted less-than condition is normalized for integer bounds",
  inverted?.toString() === "(argc > 1)",
);

const cbnz = new IRInstruction(
  0x2000,
  0x2004,
  IROpcode.CJmp,
  [
    reg("w0"),
    new IRConstant(0x2010, 64),
  ],
  undefined,
  undefined,
  "cbnz",
);
cbnz.condCode = "al";
cbnz.jump = 0x2010;
cbnz.fail = 0x2004;

const cbnzRecovery = new ConditionRecovery([cbnz], mapOperand);
const cbnzFact = cbnzRecovery.branchFactAt(0);
assert("cbnz branch fact is recovered", cbnzFact !== undefined);
assert(
  "cbnz condition tests the branch register against zero",
  cbnzFact?.condition.toString() === "(w0 != 0)",
);
assert(
  "cbnz preserves taken and fallthrough targets",
  cbnzFact?.trueTarget === 0x2010 && cbnzFact?.falseTarget === 0x2004,
);
for (
  const [mnemonic, op] of [["beqz", BinaryOperator.Eq], [
    "bnez",
    BinaryOperator.Ne,
  ]] as const
) {
  const inst = new IRInstruction(
    4,
    8,
    IROpcode.CJmp,
    [reg("a0")],
    undefined,
    undefined,
    mnemonic,
  );
  inst.jump = 24;
  inst.fail = 8;
  const condition = new ConditionRecovery([inst], mapOperand).branchFactAt(0)
    ?.condition;
  assert(
    mnemonic + " compares its own register with zero",
    condition instanceof BinaryExpr && condition.op === op &&
      condition.left instanceof VarRefExpr && condition.left.name === "a0" &&
      condition.right instanceof ConstExpr && condition.right.value === 0,
  );
}

{
  const wide = new IRConstant(9007199254740993n, 64);
  for (const bound of [wide, new ConstantExpression(wide)]) {
    const compare = new IRInstruction(0, 4, IROpcode.Cmp, [reg("x3"), bound]);
    const select = new IRInstruction(4, 8, IROpcode.Cmov, [
      reg("x4"),
      reg("x5"),
      reg("x6"),
    ]);
    select.mnemonic = "csel";
    select.condCode = "ge";
    const currentInsts = [compare, select];
    const mapper = new InstructionMapper({
      currentInsts,
      exprMapper: new ExprMapper({
        currentInsts,
        localVarMap: new StackSlotNameMap(),
        getArgRegisters: () => [],
      }),
      callArgRecovery: new CallArgRecovery(),
    });
    const stmt = mapper.mapInstruction(select);
    assert(
      `lowering >= to > keeps the ${
        bound === wide ? "bare" : "wrapped"
      } bound exact`,
      stmt instanceof AssignmentNode && stmt.value instanceof ConditionalExpr &&
        stmt.value.condition instanceof BinaryExpr &&
        stmt.value.condition.right instanceof ConstExpr &&
        stmt.value.condition.right.value === 9007199254740992n,
    );
  }
}

{
  const word = new IRRegister("word", 32);
  const sign = new IRConstant(31n, 32);
  const test = new IRInstruction(4, 8, IROpcode.CJmp, [word, sign]);
  test.condCode = "tbnz";
  const recover = () =>
    new ConditionRecovery([test], mapOperand).branchFactAt(0);
  assert(
    "bare register sign bit uses its width",
    recover()?.condition.integer?.bits === 32,
  );
  test.operands = [new RegisterExpression(word), new ConstantExpression(sign)];
  assert(
    "wrapped operands recover the same sign test",
    recover()?.condition.toString() === "(word < 0)" &&
      recover()?.condition.integer?.bits === 32,
  );
  test.operands = [word, reg("31")];
  assert("a register spelling cannot supply a bit number", !recover());
}

{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "full", size: 64, offset: 0 },
      { name: "low", size: 32, offset: 0 },
      { name: "x1", size: 64, offset: 64 },
      { name: "w1", size: 32, offset: 128 },
    ],
  });
  const jump = new IRInstruction(4, 8, IROpcode.CJmp, []);
  jump.condCode = "vs";
  const overflow = (dst: string, input: string) => {
    const add = new IRInstruction(0, 4, IROpcode.Add, [
      reg(dst),
      new RegisterExpression(reg(input)),
      new IRConstant(1, 64),
    ]);
    add.mnemonic = "adds";
    return new ConditionRecovery(
      [add, jump],
      mapOperand,
      arch,
    )
      .conditionFromConsumer(jump, add);
  };
  assert(
    "overflow cannot replay an input overwritten through an alias",
    !overflow("low", "full"),
  );
  assert(
    "a profile can keep similar register names independent",
    !!overflow("w1", "x1"),
  );
}

{
  const load = new IRMemoryRef(
    reg("sp"),
    12,
    undefined,
    1,
    4,
    undefined,
    "bytes",
  );
  const compare = new IRInstruction(0, 4, IROpcode.Cmp, [
    load,
    new IRConstant(1, 32),
  ]);
  const jump = new IRInstruction(4, 8, IROpcode.CJmp, []);
  jump.condCode = "ja";
  const recover = () =>
    new ConditionRecovery([compare, jump], mapOperand)
      .conditionFromConsumer(jump, compare)?.integer;
  assert(
    "comparison widths normalize byte-sized storage",
    recover()?.bits === 32,
  );
  compare.operands[0] = new MemoryExpression(load);
  assert(
    "a wrapped load has the same unsigned width",
    recover()?.bits === 32 && !recover()?.signed,
  );
}

{
  const result = reg("v0");
  const compare = new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(result),
      new OpaqueValueExpression("cmp", "", [
        new RegisterExpression(reg("v1")),
        new RegisterExpression(reg("v2")),
      ]),
    ),
  );
  const test = new IRInstruction(0, 4, IROpcode.CJmp, [result]);
  test.condCode = "if-lez";
  const gap = new IRInstruction(12, 16, IROpcode.Nop, []);
  const condition = (insts: IRInstruction[]) =>
    new ConditionRecovery(insts, mapOperand).branchFactAt(insts.length - 1)
      ?.condition.toString();
  assert(
    "a separated compare remains a statement",
    condition([compare, gap, test]) === "(v1 <= v2)" &&
      compare.foldedInto === undefined,
  );
  assert(
    "an adjacent comparison folds even at address zero",
    condition([compare, test]) === "(v1 <= v2)" && compare.foldedInto === 0,
  );
}

// -- a zero test of a cset result is that cset's comparison -------------------
// clang -O0 spells `i < count` as
//   ldr w8, [i]; ldr w9, [count]; subs w8, w8, w9; cset w8, ge; tbnz w8, 0, exit
// The branch tests the materialized flag, so its condition is the compare the
// cset read (`i >= count`), with the operands from before the subs overwrote
// w8; tbz/cbz branch on the negation.
{
  const w8 = reg("w8");
  const w9 = reg("w9");
  const slotI = new IRMemoryRef(reg("sp"), 0xc, undefined, 1, 32);
  const slotCount = new IRMemoryRef(reg("sp"), 0x14, undefined, 1, 32);
  const load = (addr: number, dst: IRRegister, slot: IRMemoryRef) =>
    new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [dst, slot],
      new AssignExpression(
        new RegisterExpression(dst),
        new MemoryExpression(slot),
      ),
      undefined,
      "ldr",
    );
  const subs = new IRInstruction(
    0x2008,
    0x200c,
    IROpcode.Invalid,
    [w8, w8, w9],
    new AssignExpression(
      new RegisterExpression(w8),
      new BinaryOpExpression(
        "-",
        new RegisterExpression(w8),
        new RegisterExpression(w9),
      ),
    ),
    undefined,
    "subs",
  );
  subs.setsFlags = true;
  const cset = new IRInstruction(
    0x200c,
    0x2010,
    IROpcode.Cmov,
    [w8],
    new AssignExpression(
      new RegisterExpression(w8),
      new ConditionalExpression(
        new BinaryOpExpression(
          "^",
          new RegisterExpression(reg("vf")),
          new RegisterExpression(reg("nf")),
        ),
        new ConstantExpression(new IRConstant(1, 32)),
        new ConstantExpression(new IRConstant(0, 32)),
      ),
    ),
    undefined,
    "cset",
  );
  cset.condCode = "ge";
  const branchOn = (mnemonic: string, operands: IROperand[]) => {
    const branch = new IRInstruction(
      0x2010,
      0x2014,
      IROpcode.CJmp,
      operands,
      undefined,
      undefined,
      mnemonic,
    );
    branch.condCode = mnemonic;
    branch.jump = 0x2040;
    branch.fail = 0x2014;
    return branch;
  };
  const saved = load(0x2000, w8, slotI);
  const call = new IRInstruction(0x2004, 0x2008, IROpcode.Call);
  assert(
    "a call blocks an earlier arithmetic input",
    !flagInput([saved, call, subs], 2, w8, undefined),
  );
  assert(
    "a different block cannot supply flag operands",
    !flagInput(
      [saved, subs],
      1,
      w8,
      new Map([[saved.addr, 1], [subs.addr, 2]]),
    ),
  );
  const nops = Array.from(
    { length: 12 },
    (_, i) => new IRInstruction(i, i + 1, IROpcode.Nop),
  );
  assert(
    "preserved flags survive a long block",
    new ConditionRecovery([subs, ...nops, cset], mapOperand)
      .conditionForConsumer(13) !== undefined,
  );
  assert(
    "calls end flag recovery",
    !new ConditionRecovery([subs, call, cset], mapOperand).conditionForConsumer(
      2,
    ),
  );
  const conditionOf = (branch: IRInstruction) =>
    new ConditionRecovery(
      [
        load(0x2000, w8, slotI),
        load(0x2004, w9, slotCount),
        subs,
        cset,
        branch,
      ],
      mapOperand,
    ).branchFactAt(4)?.condition.toString();
  assert(
    "tbnz bit 0 of a cset result is the cset's comparison",
    conditionOf(branchOn("tbnz", [w8, new IRConstant(0, 64)])) ===
      "(i >= count)",
  );
  assert(
    "tbz bit 0 of a cset result is the negated comparison",
    conditionOf(branchOn("tbz", [w8, new IRConstant(0, 64)])) ===
      "(i < count)",
  );
  assert(
    "cbnz of a cset result is the cset's comparison",
    conditionOf(branchOn("cbnz", [w8])) === "(i >= count)",
  );
  assert(
    "cbz of a cset result is the negated comparison",
    conditionOf(branchOn("cbz", [w8])) === "(i < count)",
  );
  // Any other bit keeps the plain bit test.
  assert(
    "tbnz of another bit stays a bit test",
    conditionOf(branchOn("tbnz", [w8, new IRConstant(3, 64)])) ===
      "((w8 & 8) != 0)",
  );
}

{
  const counter = new RegisterExpression(reg("x9"));
  const load = new IRInstruction(
    0x2000,
    0x2004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      counter,
      new MemoryExpression(new IRMemoryRef(reg("x0"), 16)),
    ),
  );
  const subs = new IRInstruction(
    0x2010,
    0x2014,
    IROpcode.Sub,
    [],
    new AssignExpression(
      counter,
      new BinaryOpExpression(
        "-",
        counter,
        new ConstantExpression(new IRConstant(1, 64)),
      ),
    ),
    undefined,
    "subs",
  );
  subs.setsFlags = true;
  const back = new IRInstruction(
    0x2014,
    0x2018,
    IROpcode.CJmp,
    [],
    undefined,
    undefined,
    "bne",
  );
  back.condCode = "ne";
  const c = new ConditionRecovery(
    [load, subs, back],
    (op) => new VarRefExpr([0, 0], String(op)),
  );
  assert(
    "countdown tests the decremented register",
    c.conditionFromConsumer(back, subs)?.toString() === "(x9 != 0)",
  );
}

// On an unsigned ADDS latch the register already contains the new sum.
// Carry is determined by comparing that sum against the addend.
{
  const w = new IRRegister("w19", 32);
  for (
    const [step, code, expected] of [
      [1, "lo", "(w19 != 0)"],
      [1, "hs", "(w19 == 0)"],
      [4, "lo", "(w19 >= 4)"],
      [4, "hs", "(w19 < 4)"],
    ] as const
  ) {
    const k = new IRConstant(step, 32);
    const add = new IRInstruction(
      4,
      8,
      IROpcode.Add,
      [w, w, k],
      new AssignExpression(
        new RegisterExpression(w),
        new BinaryOpExpression(
          "+",
          new RegisterExpression(w),
          new ConstantExpression(k),
        ),
      ),
      undefined,
      "adds",
    );
    add.setsFlags = true;
    const jump = new IRInstruction(8, 12, IROpcode.CJmp, []);
    jump.condCode = code;
    const cond = new ConditionRecovery(
      [add, jump],
      (op) => new VarRefExpr([4, 8], String(op)),
    ).branchFactAt(1)?.condition;
    assert(
      "carry after adds " + step + " " + code,
      cond?.toString() === expected &&
        cond.integer?.bits === 32 && !cond.integer.signed,
    );
  }
}

{
  const second = new IRInstruction(0x1004, 0x1008, IROpcode.Cmp, [
    reg("x1"),
    reg("x2"),
    new IRConstant(0, 4),
  ]);
  second.condCode = "ge";
  const consumer = new IRInstruction(0x1008, 0x100c, IROpcode.CJmp, []);
  consumer.condCode = "lt";
  const comparisons = new ConditionRecovery(
    [cmp, second, consumer],
    mapOperand,
  );
  for (const name of ["ccmp", "ccmn", "fccmp"]) {
    second.mnemonic = name;
    assert(
      name + " uses subtraction only when established",
      !!comparisons.branchFactAt(2) === (name === "ccmp"),
    );
  }
}

// x86 CMP encodes a signed immediate that ESIL may expose as a full
// unsigned host word. The branch still compares at the destination width.
for (const bits of [8, 16, 32, 64]) {
  for (const cc of ["je", "jne"]) {
    const value = new IRRegister("value", bits);
    const max = 0xffffffffffffffffn;
    const test = new IRInstruction(
      0,
      4,
      IROpcode.Cmp,
      [value, new IRConstant(-1, 64)],
      undefined,
      undefined,
      "cmp",
    );
    test.flagResult = new BinaryOpExpression(
      BinaryOperator.Sub,
      new RegisterExpression(value),
      new ConstantExpression(new IRConstant(max, 64)),
    );
    const jump = new IRInstruction(4, 6, IROpcode.CJmp, []);
    jump.condCode = cc;
    const check = new ConditionRecovery([test, jump], mapOperand)
      .conditionForConsumer(1);
    assert(
      "compare immediate width " + bits + " " + cc,
      !!check &&
        check.right instanceof ConstExpr &&
        BigInt(check.right.value as bigint) === BigInt.asUintN(bits, max) &&
        check.op === (cc === "je" ? BinaryOperator.Eq : BinaryOperator.Ne),
    );
  }
}

for (const mode of ["store", "clobbered", "consumed", "disjoint"]) {
  const bb = new IRBasicBlock(0);
  const src = new IRMemoryRef(reg("rax"), 0, undefined, 1, 8);
  const dst = new IRMemoryRef(
    reg("rax"),
    mode === "disjoint" ? 8 : 0,
    undefined,
    1,
    8,
  );
  const zero = new IRConstant(0, 8);
  const cmp = new IRInstruction(
    0,
    4,
    IROpcode.Cmp,
    [src, zero],
    undefined,
    undefined,
    "cmp",
  );
  cmp.flagResult = new BinaryOpExpression(
    "-",
    new MemoryExpression(src),
    new ConstantExpression(zero),
  );
  const store = new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(dst),
      new ConstantExpression(new IRConstant(1, 8)),
    ),
  );
  store.setsFlags = mode === "clobbered";
  const use = new IRInstruction(
    8,
    12,
    IROpcode.CJmp,
    [],
    new ConditionalEffectExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      [],
    ),
  );
  for (const i of [cmp, store, use]) bb.addInstruction(i);
  const currentInsts = bb.instructions;
  const exprMapper = new ExprMapper({
    currentInsts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const plan = new SavedComparisons(
    ArchModel.fromRegisterProfile(),
    (op) => exprMapper.mapOperand(op),
  );
  plan.collect(bb, new Set(mode === "consumed" ? [4] : []));
  const saved = plan.at(cmp)?.[0];
  assert(
    "sample comparison before intervening " + mode,
    mode === "store"
      ? !!saved && saved.addrRange[0] === 0 &&
        !!use.sourceCondition?.toString().includes(saved.target.toString())
      : !saved && !use.sourceCondition,
  );
}

for (const bits of [8, 16, 32]) {
  const a = new IRRegister("low", bits), b = new IRRegister("arg", bits);
  const cmp = new IRInstruction(
    0,
    2,
    IROpcode.Cmp,
    [a, b],
    undefined,
    undefined,
    "cmp",
  );
  cmp.flagResult = new BinaryOpExpression(
    BinaryOperator.Sub,
    new RegisterExpression(a),
    new RegisterExpression(b),
  );
  const jump = new IRInstruction(2, 4, IROpcode.CJmp, []);
  jump.condCode = "je";
  const widen = (value: IROperand) =>
    new VarRefExpr([0, 2], String(value), TypeInfo.integer(64));
  const check = new ConditionRecovery([cmp, jump], widen).conditionForConsumer(
    1,
  )!;
  const gen = new CCodeGenerator();
  gen.casts = false;
  for (const cond of [check, ConditionRecovery.invertCondition(check)!]) {
    const text = gen.generateExpression(cond, 0);
    assert(
      "register equality reads both " + bits + "-bit views: " + text,
      text.split("(uint" + bits + "_t)").length === 3,
    );
  }
}

for (
  const mode of [
    "shl",
    "shr",
    "sar",
    "sar64",
    "sar-width",
    "sar-raw",
    "other-count",
    "other-dst",
    "else",
    "extra",
    "narrow",
  ]
) {
  const size = mode === "narrow"
    ? 16
    : mode === "shr" || mode === "sar64"
    ? 64
    : 32;
  const dst = new RegisterExpression(
    new IRRegister(size === 64 ? "rdi" : size === 32 ? "edi" : "di", size),
  );
  const mask = (n: number) =>
    new BinaryOpExpression(
      "&",
      new ConstantExpression(new IRConstant(n, 64)),
      new RegisterExpression(new IRRegister("cl", 8)),
    );
  const shift = new BinaryOpExpression(
    mode.startsWith("sar") ? "asr" : mode === "shr" ? ">>" : "<<",
    mode === "sar" || mode === "sar-width"
      ? new BinaryOpExpression(
        "signext",
        dst,
        new ConstantExpression(new IRConstant(mode === "sar" ? 32 : 16, 64)),
      )
      : mode === "other-dst"
      ? new RegisterExpression(new IRRegister("esi", size))
      : dst,
    mask(size - 1),
  );
  const write = new AssignExpression(dst, shift);
  const effect = new ConditionalEffectExpression(
    mask(mode === "other-count" ? 63 : size - 1),
    mode === "extra" ? [write, write] : [write],
    mode === "else" ? [write] : [],
  );
  const inst = new IRInstruction(
    4,
    6,
    IROpcode.Invalid,
    [],
    effect,
    undefined,
    mode.startsWith("sar") ? "sar" : mode === "shr" ? "shr" : "shl",
  );
  const currentInsts = [inst];
  const mapper = new InstructionMapper({
    currentInsts,
    exprMapper: new ExprMapper({
      currentInsts,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => [],
    }),
    callArgRecovery: new CallArgRecovery(),
  });
  const result = mapper.mapInstruction(inst);
  assert(
    "guarded shift " + mode,
    ["shl", "shr", "sar", "sar64"].includes(mode)
      ? result instanceof AssignmentNode &&
        result.value instanceof BinaryExpr &&
        result.value.integer?.bits === size &&
        result.value.integer.signed === mode.startsWith("sar")
      : result instanceof IfNode,
  );
}

{
  const slot = new IRMemoryRef(reg("rbp"), -20, undefined, 1, 16);
  const compare = new IRInstruction(4, 8, IROpcode.Cmp, [
    slot,
    new IRRegister("ax", 16),
  ]);
  compare.mnemonic = "cmp";
  const jump = new IRInstruction(8, 10, IROpcode.CJmp);
  jump.mnemonic = "je";
  const recovery = new ConditionRecovery(
    [compare, jump],
    (op) =>
      new VarRefExpr(
        [4, 8],
        op === slot ? "key" : "value",
        TypeInfo.integer(16, op === slot),
      ),
  );
  const test = recovery.branchFactAt(1)?.condition;
  const generator = new CCodeGenerator();
  generator.casts = false;
  assert(
    "a memory and register equality compares the same low bits",
    !!test && test.integer?.bits === 16 &&
      generator.generateExpression(test, 0).includes("(uint16_t)key"),
  );
}

{
  const cmp = new IRInstruction(4, 8, IROpcode.Cmp, [
    reg("x0"),
    new IRConstant(8, 64),
  ]);
  for (
    const [opcode, code] of [[IROpcode.CJmp, "jge"], [
      IROpcode.Cmov,
      "ge",
    ]] as const
  ) {
    const use = new IRInstruction(8, 12, opcode);
    use.condCode = code;
    const fact = new ConditionRecovery([cmp, use], mapOperand)
      .conditionForConsumer(1);
    assert(
      "range facts preserve the original lower bound for " + code,
      fact?.op === BinaryOperator.Ge && fact.right instanceof ConstExpr &&
        fact.right.value === 8 &&
        fact.integer?.signed === true,
    );
  }
}
