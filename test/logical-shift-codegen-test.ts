import { GlobalConfig } from "../src/utils/Config.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
// These checks validate executable casts; readability mode is tested separately.
GlobalConfig.set("casts", true);

const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
for (const bits of [8, 16, 32, 64]) {
  const expression = new BinaryOpExpression(
    ">>",
    new RegisterExpression(new IRRegister("value", bits)),
    new ConstantExpression(new IRConstant(1, 8)),
  );
  const code = new CCodeGenerator().generateExpression(
    mapper.mapExpr(expression),
    0,
  );
  if (!code.includes(`uint${bits}_t`) || !code.includes(">> 1")) {
    throw Error(code);
  }
}
console.log("PASS logical ESIL shifts preserve unsigned operand width in C");
