// Focused tests for reusable Swift type and literal semantics.

import { ConstExpr } from "../src/ast/HighLevelAST.ts";
import {
  inferSwiftLiteralType,
  swiftSourceType,
  swiftStringTypeInfo,
} from "../src/semantics/SwiftTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "missing recovered types use the ABI fallback",
  swiftSourceType() === "Int64",
);
assert(
  "C integers lower to Swift integers",
  swiftSourceType("int") === "Int32",
);
assert(
  "native Swift types pass through",
  swiftSourceType("String") === "String",
);
assert(
  "nested C pointers retain their indirection",
  swiftSourceType("char **") ===
    "UnsafeMutablePointer<UnsafeMutablePointer<CChar>>",
);
assert(
  "const C pointees lower to UnsafePointer",
  swiftSourceType("const char *") === "UnsafePointer<CChar>",
);
assert(
  "CoreFoundation references use their Swift API spelling",
  swiftSourceType("CFStringRef") === "CFString",
);
assert(
  "unknown source types pass through",
  swiftSourceType("Widget") === "Widget",
);

const sourceString = new ConstExpr([0, 0], "voltage");
const sourceStringType = inferSwiftLiteralType(sourceString);
assert(
  "source string constants infer Swift String",
  sourceStringType?.name === "String" &&
    sourceStringType.size === 128 &&
    !sourceStringType.isPointer,
);

const canonicalString = swiftStringTypeInfo();
assert(
  "canonical Swift String is a 16-byte value",
  canonicalString.name === "String" &&
    canonicalString.size === 128 &&
    !canonicalString.isPointer,
);

const packedString = new ConstExpr([0, 0], 0x64636261);
(packedString as any).asciiComment = "abcd";
assert(
  "decoded packed strings infer Swift String",
  inferSwiftLiteralType(packedString)?.name === "String",
);
assert(
  "ordinary numeric constants have no Swift-specific type",
  inferSwiftLiteralType(new ConstExpr([0, 0], 42)) === undefined,
);
