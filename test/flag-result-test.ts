import { ConditionRecovery } from "../src/analysis/ConditionRecovery.ts";
import { BinaryExpr, ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

const parser = new EsilParser(new Map([["value", 32]]));
const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
function condition(
  mnemonic: string,
  esil: string,
  operands: Array<IRRegister | IRConstant>,
) {
  const comparison = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Cmp,
    operands,
    undefined,
    undefined,
    mnemonic,
  );
  comparison.flagResult = parser.liftAll(esil).flagResult;
  const branch = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.CJmp,
    [new IRConstant(0x2000, 32)],
    undefined,
    undefined,
    "bne",
  );
  return new ConditionRecovery(
    [comparison, branch],
    (operand) => mapper.mapOperand(operand),
  ).branchFactAt(1)?.condition;
}
const subtraction = condition("cmp", "1,value,==", [
  new IRConstant(1, 32),
  new IRRegister("value", 32),
]);
if (
  !(subtraction?.left instanceof VarRefExpr) ||
  subtraction.left.name !== "value" ||
  !(subtraction.right instanceof ConstExpr) || subtraction.right.value !== 1
) {
  throw Error(
    "comparison must use ESIL operand order rather than display operand order",
  );
}
const value = new IRRegister("value", 32);
const self = condition("test", "0,value,value,&,==", [value, value]);
if (
  !(self?.left instanceof VarRefExpr) || self.left.name !== value.name ||
  !(self.right instanceof ConstExpr) || self.right.value !== 0
) throw Error("equal register reads test the whole value");
const masked = condition("test", "0,1,value,&,==", [value, value]);
if (
  !(masked?.left instanceof BinaryExpr) || masked.left.op !== BinaryOperator.And
) {
  throw Error("a lifted mask must survive identical display operands");
}
if (condition("test", "", [value, new IRRegister("value", 64)])) {
  throw Error("different register widths cannot prove a self-test");
}
const bitTest = condition("test", "0,1,value,&,==", [
  new IRRegister("value", 32),
  new IRConstant(1, 32),
]);
if (
  !(bitTest?.left instanceof BinaryExpr) ||
  bitTest.left.op !== BinaryOperator.And ||
  !(bitTest.right instanceof ConstExpr) || bitTest.right.value !== 0
) {
  throw Error("bit tests must compare the AND result with zero");
}
console.log(
  "PASS source-first comparisons and bit-test branches preserve ESIL flag computations",
);
