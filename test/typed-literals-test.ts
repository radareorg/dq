import { booleanValue } from "../src/ast/Condition.ts";
import {
  BlockNode,
  ConstExpr,
  ExprNode,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";

const r: [number, number] = [0, 4];
function check(
  renderer: { generateFunction(fn: FunctionNode): string },
  type: TypeInfo,
  value: ExprNode,
  expected: string,
) {
  const fn = new FunctionNode(r, "sample", {
    name: "sample",
    parameters: [],
    returnType: type,
  }, new BlockNode(r, [new ReturnNode(r, value)]));
  const code = renderer.generateFunction(fn);
  if (
    !code.split("\n").some((line) =>
      line.trim().replace(/;$/, "") === "return " + expected
    )
  ) throw Error(code + " expected " + expected);
}
const go = new GoCodeGenerator(),
  rust = new RustCodeGenerator(),
  swift = new SwiftCodeGenerator();
const bool = TypeInfo.boolean();
for (const value of [0, 0n, 1, 1n]) {
  const expected = String(Boolean(value));
  for (const renderer of [go, rust, swift]) {
    check(renderer, bool, new ConstExpr(r, value), expected);
    check(renderer, bool, new ConstExpr(r, value, bool), expected);
    check(
      renderer,
      TypeInfo.integer(32),
      new ConstExpr(r, value),
      String(value),
    );
  }
  if (go.generateExpression(new ConstExpr(r, value, bool)) !== expected) {
    throw Error("Go bool " + value);
  }
}
for (const v of ["0", "1", 2n, -1]) {
  if (booleanValue(new ConstExpr(r, v)) !== undefined) {
    throw Error("not a bit " + v);
  }
}
