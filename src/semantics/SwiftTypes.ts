// Swift source-level type and literal semantics shared by analysis and codegen.

import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { type TypeInput, typeShape } from "../types/CTypeParser.ts";
import { cSourceType } from "./CSourceTypes.ts";

/** One-register Swift scalar types as analysis TypeInfo. */
export function swiftScalarTypeInfo(type: string): TypeInfo | undefined {
  const sizes: Record<string, number> = {
    Int: 64,
    UInt: 64,
    Int64: 64,
    UInt64: 64,
    Int32: 32,
    UInt32: 32,
    Int16: 16,
    UInt16: 16,
    Int8: 8,
    UInt8: 8,
    Bool: 8,
    "Bool?": 8,
    Double: 64,
    Float: 32,
    CGFloat: 64,
  };
  const bits = sizes[type];
  if (typeof bits !== "number") return;
  const scalar = new TypeInfo(type, bits);
  if (/^U?Int/.test(type)) scalar.signed = type.startsWith("Int");
  return scalar;
}

/** Canonical analysis type for Swift's 16-byte String value. */
export function swiftStringTypeInfo(): TypeInfo {
  return new TypeInfo("String", 128);
}

/** Lower a recovered C/CoreFoundation type name to Swift source spelling. */
export function swiftSourceType(name?: TypeInput): string {
  if (!name) return "Int64";
  const shape = typeShape(name);
  if (!shape) return "";
  const base = shape.constFreeBase + (shape.arraySuffix ?? "");
  let swift = cSourceType(base, "swift") ?? base;
  for (let i = 0; i < shape.pointerDepth; i++) {
    swift = i === 0 && shape.constPointee
      ? `UnsafePointer<${swift}>`
      : `UnsafeMutablePointer<${swift}>`;
  }
  return swift;
}

/** Infer Swift-native types for constants rendered as source literals. */
export function inferSwiftLiteralType(expr: ConstExpr): TypeInfo | undefined {
  if (
    typeof expr.asciiComment === "string" ||
    typeof expr.value === "string"
  ) {
    return swiftStringTypeInfo();
  }
  return undefined;
}
