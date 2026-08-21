// Dart source-level type and literal semantics for the Dart backend.
//
// Dart AOT snapshots keep every value in a tagged representation: small
// integers (Smi) are stored shifted left by one bit, and heap objects are
// tagged pointers. The decompiler recovers C-flavored types from register
// widths and calling conventions; this module lowers those to the Dart
// spellings a reader expects (`int`, `double`, `bool`, `String`, ...).

import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";

const DART_SOURCE_TYPES: Readonly<Record<string, string>> = {
  void: "void",
  bool: "bool",
  int1_t: "bool",
  char: "int",
  int8_t: "int",
  uint8_t: "int",
  int16_t: "int",
  uint16_t: "int",
  int: "int",
  int32_t: "int",
  uint32_t: "int",
  long: "int",
  int64_t: "int",
  uint64_t: "int",
  size_t: "int",
  ssize_t: "int",
  intptr_t: "int",
  uintptr_t: "int",
  float: "double",
  double: "double",
};

/** Lower a recovered C type name to its Dart source spelling. */
export function dartSourceType(name?: string): string {
  if (!name) return "dynamic";
  const trimmed = name.trim();
  const stars = (trimmed.match(/\*/g) || []).length;
  const base = trimmed.replace(/\*/g, "").replace(/\bconst\b/g, "").trim();
  if (stars > 0) {
    // A pointer in a Dart snapshot is a tagged object reference; the one
    // exception worth spelling out is a single-level byte string.
    if (base === "char" && stars === 1) return "String";
    return "Object?";
  }
  return DART_SOURCE_TYPES[base] ?? (base || "dynamic");
}

/** Canonical analysis type for a Dart tagged integer (Smi/Mint). */
export function dartIntTypeInfo(): TypeInfo {
  return new TypeInfo("int64_t", 64);
}

/**
 * Decode a Dart Small Integer (Smi). On every supported target Dart stores a
 * Smi as `value << 1`, so the logical value is the machine constant shifted
 * right by one. Returns undefined when the constant cannot be a Smi (it is
 * odd, i.e. its low tag bit marks a heap pointer) or would lose precision.
 */
export function decodeSmi(raw: number): number | undefined {
  if (!Number.isInteger(raw) || !Number.isSafeInteger(raw)) return undefined;
  if ((raw & 1) !== 0) return undefined;
  return raw / 2;
}

/** Infer Dart-native types for constants rendered as source literals. */
export function inferDartLiteralType(expr: ConstExpr): TypeInfo | undefined {
  if (
    typeof (expr as any).asciiComment === "string" ||
    typeof expr.value === "string"
  ) {
    return new TypeInfo("char *", 64);
  }
  return undefined;
}
