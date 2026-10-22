import { formatHintedInteger } from "../src/ir/IntegerFormat.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";
import { ConstExpr } from "../src/ast/HighLevelAST.ts";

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
