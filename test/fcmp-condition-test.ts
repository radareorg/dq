// AArch64 `fcmp` sets NZCV from a floating-point compare: a following `cset`
// or `b.<cc>` must read as `a > b`, not as the raw `!(vf ^ nf) & !zf` flags,
// and must not get the integer rewrites (`>= c` as `> c-1`, unsigned casts).
import {
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
} from "../src/ast/HighLevelAST.ts";
import { ConditionRecovery } from "../src/analysis/ConditionRecovery.ts";
import {
  AssignExpression,
  ConditionalExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { mnemonicToIROpcode } from "../src/arch/Instructions.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const profile = {
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "d0", size: 64, offset: 64 },
    { name: "d1", size: 64, offset: 128 },
    { name: "sp", size: 64, offset: 256 },
  ],
};
const r2 = { getRegisterProfile: () => profile } as any;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);

function mapperFor(instructions: IRInstruction[]): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
    arch: callArgRecovery.archModel(),
    currentFunctionParams: [],
  });
  return new InstructionMapper({
    r2,
    currentInsts: instructions,
    exprMapper,
    callArgRecovery,
    currentFunctionParams: [],
  });
}

assert(
  "fcmp is a compare",
  mnemonicToIROpcode("fcmp") === IROpcode.Cmp &&
    mnemonicToIROpcode("fcmpe") === IROpcode.Cmp,
);

const esil = new EsilParser(new Map([["d0", 64], ["d1", 64]]));
const fcmpEsil =
  "64,d1,F2D,NAN,64,d0,F2D,NAN,|,vf,:=,64,d1,F2D,64,d0,F2D,F==,zf,:=," +
  "64,d1,F2D,64,d0,F2D,F<,nf,:=,nf,!,vf,|,cf,:=";
const lifted = esil.liftAll(fcmpEsil);
assert(
  "fcmp ESIL lifts completely (NAN is an operation, not a register)",
  lifted.complete && lifted.effects.length === 4,
);

function fcmp(right: IRRegister | IRConstant): IRInstruction {
  const inst = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Cmp,
    [reg("d0"), right],
    undefined,
    undefined,
    "fcmp",
  );
  inst.exprs = lifted.effects;
  inst.expr = lifted.effects.at(-1);
  return inst;
}
function cset(code: string): IRInstruction {
  const inst = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Cmov,
    [reg("w0")],
    new AssignExpression(
      new RegisterExpression(reg("w0")),
      new ConditionalExpression(
        new RegisterExpression(reg("zf")),
        new ConstantExpression(new IRConstant(1, 32)),
        new ConstantExpression(new IRConstant(0, 32)),
      ),
    ),
    undefined,
    "cset",
  );
  (inst as any).condCode = code;
  return inst;
}

for (
  const [code, op] of [["gt", ">"], ["ge", ">="], ["mi", "<"], ["ls", "<="]]
) {
  const insts = [fcmp(reg("d1")), cset(code)];
  const result = mapperFor(insts).mapInstruction(insts[1]) as AssignmentNode;
  const value = result?.value;
  assert(
    `fcmp + cset ${code} is d0 ${op} d1`,
    value instanceof ConditionalExpr && value.condition instanceof BinaryExpr &&
      value.condition.op === op && /\bd0\b/.test(value.condition.toString()) &&
      /\bd1\b/.test(value.condition.toString()),
  );
}

const zero = [fcmp(new IRConstant(0, 64)), cset("ge")];
const zeroValue = (mapperFor(zero).mapInstruction(zero[1]) as AssignmentNode)
  ?.value as ConditionalExpr;
const zeroCondition = zeroValue?.condition as BinaryExpr;
assert(
  "fcmp against #0.0 keeps >= and a floating zero",
  zeroCondition?.op === ">=" && zeroCondition.right.typeInfo?.name === "double",
);

const branch = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.CJmp,
  [new IRConstant(0x2000, 64)],
  undefined,
  undefined,
  "b.hi",
);
(branch as any).condCode = "hi";
const fact = new ConditionRecovery(
  [fcmp(reg("d1")), branch],
  (operand) =>
    new ExprMapper({
      r2,
      currentInsts: [],
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => [],
    }).mapOperand(operand),
).branchFactAt(1);
assert(
  "fcmp + b.hi is an ordinary > without unsigned casts",
  fact?.condition.op === ">" && fact.condition.toString() === "(d0 > d1)",
);
console.log("fcmp-condition: all assertions passed");
