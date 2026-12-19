// test/condition-recovery-test.ts
// Focused tests for normalized condition facts.

import { ConditionRecovery } from "../src/analysis/ConditionRecovery.ts";
import { ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string): IRRegister {
  return new IRRegister(name, 64);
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

const recovery = new ConditionRecovery([cmp, branch], (op: any) => {
  if (op instanceof IRRegister && op.name === "x0") {
    return new VarRefExpr([0, 0], "argc");
  }
  if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
  return new VarRefExpr([0, 0], String(op.name || op));
});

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
(cbnz as any).condCode = "al";
(cbnz as any).jump = 0x2010;
(cbnz as any).fail = 0x2004;

const cbnzRecovery = new ConditionRecovery([cbnz], (op: any) => {
  if (op instanceof IRRegister && op.name === "w0") {
    return new VarRefExpr([0, 0], "w0");
  }
  if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
  return new VarRefExpr([0, 0], String(op.name || op));
});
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
  (cset as any).condCode = "ge";
  const branchOn = (mnemonic: string, operands: any[]) => {
    const branch = new IRInstruction(
      0x2010,
      0x2014,
      IROpcode.CJmp,
      operands,
      undefined,
      undefined,
      mnemonic,
    );
    (branch as any).condCode = mnemonic;
    (branch as any).jump = 0x2040;
    (branch as any).fail = 0x2014;
    return branch;
  };
  const mapOperand = (op: any) => {
    if (op instanceof IRMemoryRef) {
      return new VarRefExpr([0, 0], op.offset === 0xc ? "i" : "count");
    }
    if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
    return new VarRefExpr([0, 0], String(op.name || op));
  };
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
  (back as any).condCode = "ne";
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
