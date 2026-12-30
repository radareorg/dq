import { CallExpr, ConstExpr } from "../src/ast/HighLevelAST.ts";
import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";

for (
  const [generator, type, zero] of [
    [new CSharpCodeGenerator(), "int[]", "new int[0]"],
    [new JavaCodeGenerator(), "[I", "new int[0]"],
    [new KotlinCodeGenerator(), "[I", "IntArray(0)"],
    [
      new KotlinCodeGenerator(),
      "[Ljava/lang/String;",
      "arrayOfNulls<String>(0)",
    ],
  ] as const
) {
  const range: [number, number] = [66, 68];
  const call = new CallExpr(range, "__new_array", []);
  call.allocationType = type;
  const missing = generator.generateExpression(call);
  if (
    !missing.includes("__reflow_unknown_value") ||
    !missing.includes("missing array length")
  ) throw new Error(missing);
  call.args.push(new ConstExpr(range, 0));
  const empty = generator.generateExpression(call);
  if (empty !== zero) throw new Error(empty);
  console.log("PASS", missing, empty);
}
