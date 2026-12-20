import { typeInfoFromCType } from "../src/types/CTypeParser.ts";
import { rustSourceType } from "../src/semantics/RustTypes.ts";
import { csharpSourceType } from "../src/semantics/CSharpTypes.ts";
import { dartSourceType } from "../src/semantics/DartTypes.ts";
import { javaSourceType } from "../src/semantics/JavaTypes.ts";
import { kotlinSourceType } from "../src/semantics/KotlinTypes.ts";
import { swiftSourceType } from "../src/semantics/SwiftTypes.ts";

const converters = [
  javaSourceType,
  kotlinSourceType,
  csharpSourceType,
  dartSourceType,
  swiftSourceType,
];

const matrix: Array<[string, string[]]> = [
  ["int32_t", ["int", "Int", "int", "int", "Int32"]],
  ["uint32_t", ["int", "Int", "uint", "int", "UInt32"]],
  ["const int32_t", ["int", "Int", "int", "int", "Int32"]],
  ["unsigned int", ["int", "Int", "int", "unsigned int", "unsigned int"]],
  ["char *", [
    "String",
    "String",
    "nint",
    "String",
    "UnsafeMutablePointer<CChar>",
  ]],
  ["char **", [
    "Object",
    "String",
    "nint",
    "Object?",
    "UnsafeMutablePointer<UnsafeMutablePointer<CChar>>",
  ]],
  ["void *", [
    "Object",
    "Any",
    "nint",
    "dynamic",
    "UnsafeMutablePointer<Void>",
  ]],
  ["Widget *", [
    "Object",
    "Any",
    "nint",
    "Widget",
    "UnsafeMutablePointer<Widget>",
  ]],
  ["int[4]", ["int[]", "Array<Int>", "object", "int[4]", "int[4]"]],
  ["Widget[4]", [
    "Widget[]",
    "Array<Widget>",
    "object",
    "Widget[4]",
    "Widget[4]",
  ]],
  ["Mystery", ["Mystery", "Mystery", "Mystery", "Mystery", "Mystery"]],
  ["const char *", ["String", "Any", "nint", "String", "UnsafePointer<CChar>"]],
  ["volatile uint16_t", [
    "short",
    "Short",
    "ushort",
    "volatile uint16_t",
    "volatile uint16_t",
  ]],
];

for (const [input, expected] of matrix) {
  const actual = converters.map((convert) => convert(input));
  if (actual.join("\0") !== expected.join("\0")) {
    throw new Error(
      `FAIL source type ${input}: ${JSON.stringify(actual)} != ${
        JSON.stringify(expected)
      }`,
    );
  }
  const type = typeInfoFromCType(input)!;
  const typed = converters.map((convert) => convert(type));
  if (
    typed.join("\0") !== actual.join("\0") ||
    rustSourceType(type) !== rustSourceType(input)
  ) {
    throw Error(
      `FAIL type lost facts when lowering ${input}: ${JSON.stringify(typed)}`,
    );
  }
  console.log(`PASS source type ${input}`);
}
