// Dart source-level type and literal semantics for the Dart backend.
//
// Dart AOT snapshots keep every value in a tagged representation: small
// integers (Smi) are stored shifted left by one bit, and heap objects are
// tagged pointers. The decompiler recovers C-flavored types from register
// widths and calling conventions; this module lowers those to the Dart
// spellings a reader expects (`int`, `double`, `bool`, `String`, ...).

import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { cSourceType } from "./CSourceTypes.ts";

/** Lower a recovered C type name to its Dart source spelling. */
export function dartSourceType(name?: string): string {
  if (!name) return "dynamic";
  const shape = parseCTypeShape(name);
  if (!shape) return "dynamic";
  const base = shape.constFreeBase + (shape.arraySuffix ?? "");
  if (shape.pointerDepth > 0) {
    // A pointer in a Dart snapshot is a tagged object reference.
    if (base === "char" && shape.pointerDepth === 1) return "String";
    // `void *` is an untyped tagged value; Dart spells that `dynamic`.
    if (base === "void" || base === "") return "dynamic";
    // A pointer to a primitive is a raw pointer, not a Dart value.
    if (cSourceType(base, "dart")) return "Object?";
    // Otherwise the base is a recovered Dart class: use it as the type name
    // (Dart references are implicitly nullable object handles).
    return base;
  }
  return cSourceType(base, "dart") ?? (base || "dynamic");
}

/**
 * Clean a recovered Dart type token for display: drop the serialization hash
 * suffix (`Foo@9040228` -> `Foo`), normalize the empty/void/dynamic cases.
 * Mixin application chains (`A&B&C`) are kept as-is.
 */
export function cleanDartType(token?: string): string {
  if (!token) return "dynamic";
  let s = token.replace(/@[0-9a-fA-F]+/g, "").trim();
  s = s.replace(/\s*\*+$/, "").trim();
  if (s === "" || s === "dynamic") return "dynamic";
  if (s === "void") return "void";
  return s;
}

/**
 * Parse a recovered Dart function signature string of the form
 * `RET(T0,T1,...)` (T0 is the receiver) into its return token and argument
 * tokens. Returns undefined when the string is not in that shape.
 */
export function parseDartSignature(
  sig: string,
): { ret: string; args: string[] } | undefined {
  const open = sig.indexOf("(");
  if (open < 0 || !sig.endsWith(")")) return undefined;
  const ret = sig.slice(0, open).trim();
  const inner = sig.slice(open + 1, -1).trim();
  const args = inner === "" ? [] : inner.split(",").map((a) => a.trim());
  return { ret, args };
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
