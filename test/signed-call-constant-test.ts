import { swiftScalarTypeInfo } from "../src/semantics/SwiftTypes.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { SourceRenderer } from "../src/codegen/Renderers.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";

function check(
  value: number | bigint,
  type: string | undefined,
  expected: number | bigint,
) {
  const literal = new ConstExpr([0, 4], value as any);
  const call = new CallExpr([0, 4], "consume", [literal]);
  const fn = new FunctionNode([0, 4], "example", {
    name: "example",
    returnType: new TypeInfo("void", 0) as any,
    parameters: [],
  }, new BlockNode([0, 4], [new ExprStmtNode([0, 4], call)]));
  new TypePropagator({
    getFunctionType: () => ({ ret: "void", args: type ? [{ type }] : [] }),
  }).propagate(fn);
  if ((call.args[0] as ConstExpr).value !== expected) {
    throw new Error(`${type}: ${value} did not become ${expected}`);
  }
  if (literal.value !== value) {
    throw new Error("shared input constant was mutated");
  }
  const code = new CCodeGenerator().generateFunction(fn);
  const rendered = expected === 0xffffffff
    ? "UT32_MAX"
    : expected === 0xffffffffffffffffn
    ? "UT64_MAX"
    : String(expected);
  if (!code.includes(`consume(${rendered})`)) throw new Error(code);
  if (rendered === "UT64_MAX") {
    const full = new SourceRenderer({ includes: true }).render(
      new CCodeGenerator(),
      fn,
      false,
    );
    if (!full.code.includes("consume(UINT64_MAX)")) throw Error(full.code);
  }
  console.log(`PASS ${type}: ${value} -> ${expected}`);
}
check(0xffffffff, "int", -1);
check(0xffffffffn, "int32_t", -1);
check(0xffffffff, "unsigned int", 0xffffffff);
check(0xffffffff, "int64_t", 0xffffffff);
check(255, "int8_t", -1);
check(65535, "int16_t", -1);
check(-1, "uint32_t", 0xffffffff);
check(0xffffffffffffffffn, "int64_t", -1);
check(-1, "uint64_t", 0xffffffffffffffffn);
check(0xffffffff, "void *", 0xffffffff);
check(0xffffffff, "double", 0xffffffff);
check(0xffffffff, undefined, 0xffffffff);
check(1.5, "int", 1.5);
check(Number.MAX_SAFE_INTEGER + 1, "int", Number.MAX_SAFE_INTEGER + 1);

const shared = new ConstExpr([0, 4], -1);
for (
  const [type, value, expected] of [
    ["UInt64", shared, "UInt64.max"],
    ["Int64", shared, "-1"],
    ["Int64", new ConstExpr([0, 4], 1n << 63n), "Int64.min"],
    ["UInt64", new ConstExpr([0, 4], 0xffffffff), "4294967295"],
  ] as const
) {
  const fn = new FunctionNode([0, 4], "bound", {
    name: "bound",
    returnType: swiftScalarTypeInfo(type)!,
    parameters: [],
    returnTypeSource: "swift-mangled",
  }, new BlockNode([0, 4], [new ReturnNode([0, 4], value)]));
  new TypePropagator().propagate(fn);
  const code = new SwiftCodeGenerator().generateFunction(fn);
  if (!code.includes("return " + expected) || shared.value !== -1) {
    throw Error(code);
  }
}
