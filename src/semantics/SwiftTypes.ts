// Swift source-level type and literal semantics shared by analysis and codegen.

import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { cSourceType } from "./CSourceTypes.ts";

/** Canonical analysis type for Swift's 16-byte String value. */
export function swiftStringTypeInfo(): TypeInfo {
  return new TypeInfo("String", 128);
}

/** Lower a recovered C/CoreFoundation type name to Swift source spelling. */
export function swiftSourceType(name?: string): string {
  if (!name) return "Int64";
  const shape = parseCTypeShape(name);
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
    typeof (expr as any).asciiComment === "string" ||
    typeof expr.value === "string"
  ) {
    return swiftStringTypeInfo();
  }
  return undefined;
}
