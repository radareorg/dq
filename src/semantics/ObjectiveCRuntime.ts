// Objective-C runtime-call facts shared by message decoding and AST cleanup.

import {
  arcOperandRegister,
  normalizeRuntimeSymbolName,
} from "./RuntimeSymbol.ts";

const ARC_NOISE_NAMES = new Set([
  "objc_retain",
  "objc_release",
  "objc_autorelease",
  "objc_autoreleaseReturnValue",
  "objc_retainAutoreleasedReturnValue",
]);

/** Normalize imports and accept radare2's dotted Objective-C spelling. */
export function normalizeObjectiveCRuntimeName(name: string): string {
  const normalized = normalizeRuntimeSymbolName(name);
  return normalized.startsWith("objc.")
    ? normalized.replace(/\./g, "_")
    : normalized;
}

/** True for compiler-inserted Objective-C ARC calls that are noise standalone. */
export function isObjectiveCARCNoiseCall(name: string): boolean {
  const normalized = normalizeObjectiveCRuntimeName(name);
  return ARC_NOISE_NAMES.has(normalized) ||
    (normalized.startsWith("objc_") && !!arcOperandRegister(normalized));
}
