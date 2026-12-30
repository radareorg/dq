import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { recoverScaledCalls } from "../src/structurer/ScaledCall.ts";
const r: [number, number] = [8, 12];
for (const bits of [32, 64]) {
  for (
    const mode of [
      "true",
      "false",
      "different",
      "partial",
      "float",
      "another",
      "wider",
      "unreachable",
    ]
  ) {
    const type = TypeInfo.integer(bits);
    const v = (s = "tmp") => new VarRefExpr(r, s, type);
    const call = new CallExpr(
      r,
      "read_value",
      [],
      mode === "partial" ? TypeInfo.integer(16) : type,
    );
    call.doesNotReturn = mode === "unreachable";
    const sum = new BinaryExpr(
      r,
      BinaryOperator.Add,
      v(),
      mode === "different" ? v("other") : v(),
    );
    sum.integer = integerSemantics(bits);
    sum.floating = mode === "float";
    const c = new ConstExpr(r, -1);
    c.integer = integerSemantics(mode === "wider" ? 128 : bits);
    const work = new BlockNode(r, [
      new AssignmentNode(r, v(), call),
      new AssignmentNode(r, v(), sum),
    ]);
    const alt = new BlockNode(r, [
      new AssignmentNode(r, mode === "another" ? v("other") : v(), c),
    ]);
    const yes = mode !== "false";
    const branch = new IfNode(r, v("ok"), yes ? work : alt, yes ? alt : work);
    const body = new BlockNode(r, [
      new VariableDeclNode(r, "tmp", type),
      branch,
    ]);
    const fn = new FunctionNode(r, "test", {
      name: "test",
      parameters: [],
      returnType: type,
    }, body);
    recoverScaledCalls(fn);
    const result = body.statements[1];
    if (!["true", "false"].includes(mode)) {
      if (result !== branch) throw Error(mode);
      continue;
    }
    if (
      !(result instanceof AssignmentNode &&
        result.value instanceof ConditionalExpr)
    ) throw Error(mode);
    const expr = result.value;
    const text = new CCodeGenerator().generateExpression(expr, 0);
    if (
      text.split("read_value()").length !== 2 ||
      !text.includes("uint" + bits + "_t") || !text.includes("<< 1") ||
      ((text.indexOf("read_value") < text.indexOf(":")) !== yes)
    ) throw Error(mode + " " + text);
  }
}
console.log(
  "PASS selected self-add uses one conditional call with unsigned wrap",
);
