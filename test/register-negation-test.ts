import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRRegister,
  RegisterExpression,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import { recoverRegisterNegation } from "../src/semantics/RegisterNegation.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
for (const bits of [32, 64]) {
  for (const mode of ["left", "right", "mask", "other", "wrong", "float"]) {
    const v = (s: string) => new RegisterExpression(new IRRegister(s, bits));
    const c = (n: bigint) => new ConstantExpression(new IRConstant(n, bits));
    const mask = c((1n << BigInt(bits)) - BigInt(mode === "mask" ? 2 : 1));
    const arg = v(mode === "other" ? "y" : "x");
    const complement = mode === "right"
      ? new BinaryOpExpression("^", arg, mask)
      : new BinaryOpExpression("^", mask, arg);
    const one = c(mode === "wrong" ? 2n : 1n);
    const add = mode === "right"
      ? new BinaryOpExpression("+", complement, one)
      : new BinaryOpExpression("+", one, complement);
    if (mode === "float") add.floating = 32;
    const assign = new AssignExpression(v("x"), add);
    recoverRegisterNegation(assign);
    if (mode !== "left" && mode !== "right") {
      if (assign.src !== add) throw Error(mode);
      continue;
    }
    if (
      !(assign.src instanceof UnaryOpExpression) ||
      assign.src.operand !== arg || assign.src.integer?.bits !== bits
    ) throw Error(mode);
    for (const casts of [true, false]) {
      GlobalConfig.set("casts", casts);
      const expression = mapper.mapExpr(assign.src);
      const output = new CCodeGenerator().generateExpression(expression, 0);
      if (
        !output.includes("-(uint" + bits + "_t)") ||
        output.split("x").length !== 2
      ) throw Error(output);
    }
  }
}
console.log(
  "PASS register NEG retains modular width with casts enabled or hidden",
);
