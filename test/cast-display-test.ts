import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

const range: [number, number] = [0, 4];
const generator = new CCodeGenerator();
const value = new VarRefExpr(range, "value", TypeInfo.integer(32));
value.integer = integerSemantics(32);
const sum = new BinaryExpr(
  range,
  BinaryOperator.Add,
  value,
  new ConstExpr(range, -1),
);
sum.integer = integerSemantics(64);
const expression = new CastExpr(range, TypeInfo.integer(32, false), sum);
const memory = new MemExpr(range, expression, TypeInfo.integer(8, false));
const original = JSON.stringify(memory);
const setting = GlobalConfig.getBoolean("casts") ?? false;
try {
  if (
    GlobalConfig.getBoolean("casts") !== false ||
    GlobalConfig.getOptions("casts")?.join(",") !== "true,false"
  ) {
    throw Error(
      "cast display must default off and expose boolean config choices",
    );
  }
  const wide = new ConstExpr(range, (1n << 127n) + 1n);
  wide.integer = integerSemantics(128);
  const defaultRendering = generator.generateExpression(memory);
  if (
    generator.generateExpression(wide) !== "0x80000000000000000000000000000001"
  ) {
    throw Error("default rendering must hide scalar casts");
  }
  GlobalConfig.set("casts", true);
  if (!generator.generateExpression(wide).includes("(__uint128_t)")) {
    throw Error(
      "explicit cast display must retain executable wide-literal conversions",
    );
  }
  const shown = generator.generateExpression(memory);
  GlobalConfig.set("casts", false);
  const hidden = generator.generateExpression(memory);
  if (hidden !== defaultRendering) {
    throw Error("casts=false differs from the default");
  }
  if (
    generator.generateExpression(wide) !== "0x80000000000000000000000000000001"
  ) {
    throw Error("wide literal ignored hidden cast setting");
  }
  if (
    !/\(uint(?:32|64)_t\)/.test(shown) || /\(uint(?:32|64)_t\)/.test(hidden) ||
    !hidden.includes("uint8_t *") || !hidden.includes("value + -1")
  ) {
    throw Error(
      `cast visibility or memory access type lost\n${shown}\n${hidden}`,
    );
  }
  const text = generator.generateExpression(
    new ConstExpr(range, "(uint32_t)value"),
  );
  if (!text.includes("(uint32_t)value")) {
    throw Error("cast toggle rewrote a string literal");
  }
  GlobalConfig.set("casts", true);
  if (
    generator.generateExpression(memory) !== shown ||
    JSON.stringify(memory) !== original
  ) {
    throw Error(
      "cast toggle must be reversible without changing AST integer semantics",
    );
  }
} finally {
  GlobalConfig.set("casts", setting);
}
console.log(
  "PASS cast visibility toggles scalar rendering while preserving memory types, literals and AST semantics",
);
