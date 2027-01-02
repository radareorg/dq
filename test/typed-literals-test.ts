import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { booleanSelection, booleanValue } from "../src/ast/Condition.ts";
import {
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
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
const c = new CCodeGenerator(), cpp = new CPlusPlusCodeGenerator();
const go = new GoCodeGenerator(),
  rust = new RustCodeGenerator(),
  swift = new SwiftCodeGenerator();
const bool = TypeInfo.boolean();
for (const value of [0, 0n, 1, 1n]) {
  const expected = String(Boolean(value));
  for (const renderer of [c, cpp, go, rust, swift]) {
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

const ptr = new TypeInfo("void *", 64, true);
const optional = new TypeInfo("UnsafeMutablePointer<Int>?", 64);
for (const value of [0, 0n]) {
  const zero = new ConstExpr(r, value);
  const cast = new CastExpr(r, ptr, zero);
  for (const literal of [zero, cast]) {
    check(c, ptr, literal, "NULL");
    check(cpp, ptr, literal, "nullptr");
    check(rust, ptr, literal, "core::ptr::null_mut()");
    check(swift, optional, literal, "nil");
  }
  check(go, ptr, zero, "nil");
  check(go, ptr, cast, "nil");
  check(
    go,
    new TypeInfo("any", 128),
    new ConstExpr(r, value, ptr),
    "(*byte)(nil)",
  );
  check(
    go,
    new TypeInfo("any", 128),
    new ConstExpr(r, value, TypeInfo.integer(32)),
    "0",
  );
  check(go, new TypeInfo("any", 128), cast, "(*byte)(nil)");
  check(rust, new TypeInfo("const int *", 64, true), zero, "core::ptr::null()");
  check(swift, new TypeInfo("Bool?", 8), zero, "false");
  check(swift, new TypeInfo("Int?", 64), zero, "0");
}
check(swift, new TypeInfo("Bool?", 8), new ConstExpr(r, 2n), "nil");

import { BinaryOperator } from "../src/ir/IRTypes.ts";
const flag = new VarRefExpr(r, "flag", bool);
const select = (
  yes: number | bigint,
  no: number | bigint,
  condition: ExprNode = flag,
) =>
  new ConditionalExpr(
    r,
    condition,
    new ConstExpr(r, yes),
    new ConstExpr(r, no),
  );
for (const renderer of [c, cpp, go, rust, swift]) {
  check(renderer, bool, select(1n, 0), "flag");
  check(renderer, bool, select(0n, 1), "!(flag)");
}
const less = new BinaryExpr(
  r,
  BinaryOperator.Lt,
  new VarRefExpr(r, "x", TypeInfo.float(64)),
  new VarRefExpr(r, "y", TypeInfo.float(64)),
);
less.floatCompareBits = 64;
check(swift, bool, select(0, 1, less), "!((x < y))");
check(c, TypeInfo.integer(32), select(0, 1), "(flag ? 0 : 1)");
for (const value of [select(0, 0), select(1, 1), select(1, 2), select(-1, 0)]) {
  if (booleanSelection(value)) throw Error("unsafe ternary simplification");
}

for (const renderer of [c, cpp]) {
  const high = new ConstExpr(r, (1n << 64n) - 900n);
  const low = new ConstExpr(r, (1n << 63n) - 2n);
  for (const casts of [false, true]) {
    renderer.casts = casts;
    if (
      renderer.generateExpression(high, 0) !== "18446744073709550716ULL" ||
      renderer.generateExpression(low, 0) !== "9223372036854775806"
    ) {
      throw Error("decimal literal out of range for its C type");
    }
  }
}
