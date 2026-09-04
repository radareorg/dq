// test/condition-recovery-test.ts
// Focused tests for normalized condition facts.

import { ConditionRecovery } from "../src/analysis/ConditionRecovery.ts";
import { ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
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
(branch as any).condCode = "lt";
(branch as any).jump = 0x1010;
(branch as any).fail = 0x1008;

const recovery = new ConditionRecovery([cmp, branch], (op: any) => {
  if (op instanceof IRRegister && op.name === "x0") {
    return new VarRefExpr([0, 0], "argc");
  }
  if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
  return new VarRefExpr([0, 0], String(op.name || op));
});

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
