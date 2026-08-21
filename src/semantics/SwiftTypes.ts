// Swift source-level type and literal semantics shared by analysis and codegen.

import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";

const SWIFT_SOURCE_TYPES: Readonly<Record<string, string>> = {
  void: "Void",
  bool: "Bool",
  int1_t: "Bool",
  char: "CChar",
  int8_t: "Int8",
  uint8_t: "UInt8",
  int16_t: "Int16",
  uint16_t: "UInt16",
  int: "Int32",
  int32_t: "Int32",
  uint32_t: "UInt32",
  long: "Int",
  int64_t: "Int64",
  uint64_t: "UInt64",
  size_t: "UInt",
  CFAllocatorRef: "CFAllocator",
  CFArrayRef: "CFArray",
  CFDictionaryRef: "CFDictionary",
  CFMutableStringRef: "CFMutableString",
  CFStringRef: "CFString",
};

/** Canonical analysis type for Swift's 16-byte String value. */
export function swiftStringTypeInfo(): TypeInfo {
  return new TypeInfo("String", 128);
}

/** Lower a recovered C/CoreFoundation type name to Swift source spelling. */
export function swiftSourceType(name?: string): string {
  if (!name) return "Int64";
  const trimmed = name.trim();
  const stars = (trimmed.match(/\*/g) || []).length;
  const constPointee = /\bconst\b/.test(trimmed.split("*", 1)[0]);
  const base = trimmed.replace(/\*/g, "").replace(/\bconst\b/g, "").trim();
  let swift = SWIFT_SOURCE_TYPES[base] ?? base;
  for (let i = 0; i < stars; i++) {
    swift = i === 0 && constPointee
      ? `UnsafePointer<${swift}>`
      : `UnsafeMutablePointer<${swift}>`;
  }
  return swift;
}

/** Infer Swift-native types for constants rendered as source literals. */
export function inferSwiftLiteralType(expr: ConstExpr): TypeInfo | undefined {
  if (
    typeof (expr as any).asciiComment === "string" ||
    typeof expr.value === "string"
  ) {
    return swiftStringTypeInfo();
  }
  return undefined;
}
