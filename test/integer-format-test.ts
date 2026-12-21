import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { formatHintedInteger } from "../src/ir/IntegerFormat.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";
import { ConstExpr } from "../src/ast/HighLevelAST.ts";
import { ConstantExpression, IRConstant } from "../src/ir/IR.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

for (
  const [value, base, bits, expected] of [
    [0xffffffff, 10, 32, "-1"],
    [0xffffffff, 10, 64, "4294967295"],
    [-1, 11, 32, "4294967295"],
    [-1n, 11, 64, "18446744073709551615"],
    [-1, 16, 32, "0xffffffff"],
    [255, 10, 8, "-1"],
    [5, 2, 32, "0b101"],
    [8, 8, 32, "010"],
    [0, 8, 32, "0"],
    [0x0100007f, 32, 32, "0x100007f /* 127.0.0.1 */"],
    [-1, 32, 32, "0xffffffff /* 255.255.255.255 */"],
  ] as const
) {
  const literal = new ConstExpr([0, 4], value as any);
  literal.integerFormat = { base, bits };
  const generated = new CCodeGenerator().generateExpression(literal, 0);
  if (generated !== expected) {
    throw Error(`${value}/${base}/${bits}: ${generated}`);
  }
  if (literal.value !== value) throw Error("formatting changed machine value");
  console.log(`PASS ${value}/${base}/${bits} -> ${expected}`);
}
for (const value of [1.5, Number.MAX_SAFE_INTEGER + 1, "hello"]) {
  if (formatHintedInteger(value, { base: 10, bits: 32 }) !== undefined) {
    throw Error("inexact value accepted");
  }
}
for (const bits of [0, 65, NaN, 1.5]) {
  if (formatHintedInteger(1, { base: 10, bits }) !== undefined) {
    throw Error("invalid width accepted");
  }
}
const octal = new ConstExpr([0, 4], 8);
octal.integerFormat = { base: 8, bits: 32 };
if (new PythonCodeGenerator().generateExpression(octal, 0) !== "0o10") {
  throw Error("invalid Python octal");
}

const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
  r2: {
    getNameAt: () => "obj.example",
    getEnumNameForValue: () => "Example.VALUE",
  } as any,
});
for (const value of [0, 0x41414141, 0x10000000]) {
  const constant = new IRConstant(value, 32);
  constant.integerFormat = { base: 16, bits: 32 };
  constant.resolvedString = "automatic string interpretation";
  (constant as any).asciiString = "AAAA";
  const mapped = mapper.mapExpr(new ConstantExpression(constant));
  const rendered = new CCodeGenerator().generateExpression(mapped, 0);
  if (rendered !== `0x${value.toString(16)}`) {
    throw Error(`explicit numeric hint lost: ${rendered}`);
  }
}

const ipv4 = new ConstExpr([0, 4], 0x0100007f);
ipv4.integerFormat = { base: 32, bits: 32 };
const pythonIpv4 = new PythonCodeGenerator().generateExpression(ipv4, 0);
if (pythonIpv4 !== '(0x100007f, "127.0.0.1")[0]') {
  throw Error("IPv4 must remain a Python integer expression");
}

// Bit masks default to hexadecimal without changing values or explicit hints.
const { BinaryExpr, VarRefExpr } = await import("../src/ast/HighLevelAST.ts");
const { integerSemantics } = await import("../src/ir/IntegerSemantics.ts");
for (const generator of [new CCodeGenerator(), new PythonCodeGenerator()]) {
  for (const operator of [BinaryOperator.And, BinaryOperator.Or]) {
    for (
      const [value, hex] of [[1073741823, "0x3fffffff"], [255, "0xff"], [
        -4,
        "-0x4",
      ]] as const
    ) {
      const operand = new ConstExpr([0, 4], value);
      const expression = new BinaryExpr(
        [0, 4],
        operator,
        new VarRefExpr([0, 4], "value"),
        operand,
      );
      expression.integer = integerSemantics(32);
      const before = JSON.stringify(expression);
      const rendered = generator.generateExpression(expression, 0);
      if (!rendered.includes(hex) || JSON.stringify(expression) !== before) {
        throw Error(`bitwise hex lost or AST mutated: ${rendered}`);
      }
      operand.integerFormat = { base: 10, bits: 32 };
      const decimal = generator.generateExpression(expression, 0);
      if (!decimal.includes(String(value)) || decimal.includes(hex)) {
        throw Error(`explicit decimal hint lost: ${decimal}`);
      }
    }
  }
  const arithmetic = new BinaryExpr(
    [0, 4],
    BinaryOperator.Add,
    new VarRefExpr([0, 4], "value"),
    new ConstExpr([0, 4], 255),
  );
  if (generator.generateExpression(arithmetic, 0).includes("0xff")) {
    throw Error("arithmetic literals unexpectedly changed base");
  }
}
console.log(
  "PASS C and Python bitwise masks default to hex and preserve explicit formats",
);
const explicitMask = new ConstExpr([0, 4], 0xffffffff);
explicitMask.integerFormat = { base: 11, bits: 32 };
const explicitBitwise = new BinaryExpr(
  [0, 4],
  BinaryOperator.And,
  new VarRefExpr([0, 4], "value"),
  explicitMask,
);
if (
  !new CCodeGenerator().generateExpression(explicitBitwise, 0).includes(
    "4294967295",
  )
) {
  throw Error("all-ones mask alias overrode explicit unsigned decimal hint");
}

for (const generator of [new CCodeGenerator(), new PythonCodeGenerator()]) {
  const wide = new ConstExpr([0, 4], ((1n << 100n) + 7n) as any);
  const expression = new BinaryExpr(
    [0, 4],
    BinaryOperator.Or,
    new VarRefExpr([0, 4], "value"),
    wide,
  );
  if (
    !generator.generateExpression(expression, 0).includes(
      "0x10000000000000000000000007",
    )
  ) {
    throw Error("automatic hex formatting truncated a wide literal");
  }
}

import { TypeInfo } from "../src/ir/IR.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import { ValaCodeGenerator } from "../src/codegen/ValaCodeGenerator.ts";

const max64 = new ConstExpr(
  [0, 4],
  0xffffffffffffffffn,
  TypeInfo.integer(64, false),
);
const min32 = new ConstExpr([0, 4], -2147483648, TypeInfo.integer(32));
for (
  const [renderer, max, min] of [
    [new CCodeGenerator(), "UT64_MAX", "ST32_MIN"],
    [new CPlusPlusCodeGenerator(), "UT64_MAX", "ST32_MIN"],
    [new ValaCodeGenerator(), "uint64.MAX", "int32.MIN"],
    [new SwiftCodeGenerator(), "UInt64.max", "Int32.min"],
    [new RustCodeGenerator(), "u64::MAX", "i32::MIN"],
    [new CSharpCodeGenerator(), "ulong.MaxValue", "int.MinValue"],
    [new JavaCodeGenerator(), undefined, "Integer.MIN_VALUE"],
    [new KotlinCodeGenerator(), undefined, "Int.MIN_VALUE"],
  ] as const
) {
  const high = renderer.generateExpression(max64, 0),
    low = renderer.generateExpression(min32, 0);
  if (max && high !== max || low !== min) {
    throw Error(renderer.constructor.name + " " + high + " " + low);
  }
}
const goLimits = new GoCodeGenerator();
if (
  goLimits.generateExpression(max64) !== "math.MaxUint64" ||
  !goLimits.imports.has("math")
) throw Error("missing Go limit import");
const swiftLimits = new SwiftCodeGenerator();
for (
  const value of [
    -1,
    0,
    0xffffffff,
    0xffffffffffffffffn - 1n,
    Number(0xffffffffffffffffn),
  ]
) {
  const n = new ConstExpr([0, 4], value, max64.typeInfo);
  if (swiftLimits.generateExpression(n) !== String(value)) {
    throw Error("not a UInt64 bound: " + value);
  }
}
const cLimits = new CCodeGenerator();
max64.integerFormat = { bits: 64, base: 16 };
if (cLimits.generateExpression(max64, 0) !== "0xffffffffffffffff") {
  throw Error("lost explicit format");
}
