// Small, authoritative facts for CoreFoundation calls that radare2 commonly
// imports without prototypes. These facts guide argument recovery without
// coupling the renderers to a platform ABI.

import { TypeInfo } from "../ir/IR.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";

export interface CoreFoundationParameterInfo {
  name: string;
  type: string;
}

export interface CoreFoundationCallInfo {
  /** Number of ABI value slots consumed before any aggregate reconstruction. */
  argumentCount: number;
  variadic?: boolean;
  returnType: string;
  /** Source-level parameters, after reconstructing aggregate ABI slots. */
  parameters: CoreFoundationParameterInfo[];
  encodingArguments?: number[];
  allocatorArguments?: number[];
  aggregateArguments?: Array<{
    start: number;
    count: number;
    constructor: string;
  }>;
}

const CALLS: Record<string, CoreFoundationCallInfo> = {
  CFRetain: {
    argumentCount: 1,
    returnType: "CFTypeRef",
    parameters: [{ name: "cf", type: "CFTypeRef" }],
  },
  CFRelease: {
    argumentCount: 1,
    returnType: "void",
    parameters: [{ name: "cf", type: "CFTypeRef" }],
  },
  CFStringAppend: {
    argumentCount: 2,
    returnType: "void",
    parameters: [
      { name: "theString", type: "CFMutableStringRef" },
      { name: "appendedString", type: "CFStringRef" },
    ],
  },
  CFStringAppendCharacters: {
    argumentCount: 3,
    returnType: "void",
    parameters: [
      { name: "theString", type: "CFMutableStringRef" },
      { name: "chars", type: "const UniChar *" },
      { name: "numChars", type: "CFIndex" },
    ],
  },
  CFStringAppendFormat: {
    argumentCount: 3,
    variadic: true,
    returnType: "void",
    parameters: [
      { name: "theString", type: "CFMutableStringRef" },
      { name: "formatOptions", type: "CFDictionaryRef" },
      { name: "format", type: "CFStringRef" },
    ],
  },
  CFStringCompare: {
    argumentCount: 3,
    returnType: "CFComparisonResult",
    parameters: [
      { name: "theString1", type: "CFStringRef" },
      { name: "theString2", type: "CFStringRef" },
      { name: "compareOptions", type: "CFStringCompareFlags" },
    ],
  },
  CFStringCreateArrayBySeparatingStrings: {
    argumentCount: 3,
    returnType: "CFArrayRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "string", type: "CFStringRef" },
      { name: "separatorString", type: "CFStringRef" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateCopy: {
    argumentCount: 2,
    returnType: "CFStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "theString", type: "CFStringRef" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateMutable: {
    argumentCount: 2,
    returnType: "CFMutableStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "maxLength", type: "CFIndex" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateMutableCopy: {
    argumentCount: 3,
    returnType: "CFMutableStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "maxLength", type: "CFIndex" },
      { name: "theString", type: "CFStringRef" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateWithCString: {
    argumentCount: 3,
    returnType: "CFStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "cStr", type: "const char *" },
      { name: "encoding", type: "CFStringEncoding" },
    ],
    encodingArguments: [2],
    allocatorArguments: [0],
  },
  CFStringCreateWithFormat: {
    argumentCount: 3,
    variadic: true,
    returnType: "CFStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "formatOptions", type: "CFDictionaryRef" },
      { name: "format", type: "CFStringRef" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateWithFormatAndArguments: {
    argumentCount: 4,
    returnType: "CFStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "formatOptions", type: "CFDictionaryRef" },
      { name: "format", type: "CFStringRef" },
      { name: "arguments", type: "va_list" },
    ],
    allocatorArguments: [0],
  },
  CFStringCreateWithSubstring: {
    argumentCount: 4,
    returnType: "CFStringRef",
    parameters: [
      { name: "alloc", type: "CFAllocatorRef" },
      { name: "str", type: "CFStringRef" },
      { name: "range", type: "CFRange" },
    ],
    allocatorArguments: [0],
    aggregateArguments: [{
      start: 2,
      count: 2,
      constructor: "CFRangeMake",
    }],
  },
  CFStringGetCString: {
    argumentCount: 4,
    returnType: "Boolean",
    parameters: [
      { name: "theString", type: "CFStringRef" },
      { name: "buffer", type: "char *" },
      { name: "bufferSize", type: "CFIndex" },
      { name: "encoding", type: "CFStringEncoding" },
    ],
    encodingArguments: [3],
  },
  CFStringGetCStringPtr: {
    argumentCount: 2,
    returnType: "const char *",
    parameters: [
      { name: "theString", type: "CFStringRef" },
      { name: "encoding", type: "CFStringEncoding" },
    ],
    encodingArguments: [1],
  },
  CFStringGetLength: {
    argumentCount: 1,
    returnType: "CFIndex",
    parameters: [{ name: "theString", type: "CFStringRef" }],
  },
  CFStringGetMaximumSizeForEncoding: {
    argumentCount: 2,
    returnType: "CFIndex",
    parameters: [
      { name: "length", type: "CFIndex" },
      { name: "encoding", type: "CFStringEncoding" },
    ],
    encodingArguments: [1],
  },
  CFStringHasPrefix: {
    argumentCount: 2,
    returnType: "Boolean",
    parameters: [
      { name: "theString", type: "CFStringRef" },
      { name: "prefix", type: "CFStringRef" },
    ],
  },
  CFStringHasSuffix: {
    argumentCount: 2,
    returnType: "Boolean",
    parameters: [
      { name: "theString", type: "CFStringRef" },
      { name: "suffix", type: "CFStringRef" },
    ],
  },
};

const STRING_ENCODINGS = new Map<number, string>([
  [0x0600, "kCFStringEncodingASCII"],
  [0x08000100, "kCFStringEncodingUTF8"],
]);

export function normalizeCoreFoundationName(name: string): string {
  return String(name || "").trim()
    .replace(/^(?:sym\.imp\.|sym\.|imp\.|reloc\.)/, "")
    .replace(/^_+/, "");
}

export function coreFoundationCallInfo(
  name: string,
): CoreFoundationCallInfo | undefined {
  return CALLS[normalizeCoreFoundationName(name)];
}

/** Function-type shape used by radare2's `tfj`/`afcfj` consumers. */
export interface CoreFoundationPrototype {
  name: string;
  ret: string;
  args: CoreFoundationParameterInfo[];
}

/**
 * Return a fresh, normalized prototype for a known CoreFoundation call.
 * Variadic functions include r2's conventional `{ type: "..." }` marker.
 */
export function coreFoundationPrototype(
  name: string,
): CoreFoundationPrototype | undefined {
  const normalized = normalizeCoreFoundationName(name);
  const info = CALLS[normalized];
  if (!info) return undefined;
  const args = info.parameters.map((parameter) => ({ ...parameter }));
  if (info.variadic) args.push({ name: "...", type: "..." });
  return { name: normalized, ret: info.returnType, args };
}

const CORE_FOUNDATION_REFERENCE_TYPES = new Set([
  "CFAllocatorRef",
  "CFArrayRef",
  "CFDictionaryRef",
  "CFMutableStringRef",
  "CFStringRef",
  "CFTypeRef",
]);

const CORE_FOUNDATION_SCALAR_BITS = new Map<string, number>([
  ["Boolean", 8],
  ["CFStringEncoding", 32],
  ["UniChar", 16],
]);

const CORE_FOUNDATION_ABI_SCALARS = new Set([
  "CFComparisonResult",
  "CFIndex",
  "CFStringCompareFlags",
]);

/**
 * Parse a catalog type without expanding CoreFoundation reference typedefs.
 * A `CFStringRef` therefore renders with its public spelling while still
 * participating in pointer-aware analysis.
 */
export function coreFoundationTypeInfo(
  type: unknown,
  pointerBits = 64,
): TypeInfo | undefined {
  if (typeof type !== "string") return undefined;
  const normalized = type.trim().replace(/\s+/g, " ");
  if (!normalized || normalized === "...") return undefined;
  const abiBits = Number.isFinite(pointerBits) && pointerBits > 0
    ? pointerBits
    : 64;

  const pointerDepth = (normalized.match(/\*/g) || []).length;
  const spelledBase = normalized.replace(/\*/g, "").trim();
  const unqualified = spelledBase.replace(/\bconst\b/g, "").trim();

  let parsed: TypeInfo;
  if (CORE_FOUNDATION_REFERENCE_TYPES.has(unqualified)) {
    parsed = new TypeInfo(
      unqualified,
      abiBits,
      true,
      false,
      undefined,
      new TypeInfo(unqualified.replace(/Ref$/, ""), 0),
    );
  } else if (CORE_FOUNDATION_ABI_SCALARS.has(unqualified)) {
    parsed = new TypeInfo(unqualified, abiBits);
  } else {
    const scalarBits = CORE_FOUNDATION_SCALAR_BITS.get(unqualified);
    parsed = scalarBits !== undefined
      ? new TypeInfo(unqualified, scalarBits)
      : typeInfoFromCType(unqualified) ?? new TypeInfo(unqualified, 0);
  }

  if (pointerDepth === 0) return parsed;
  let spelling = spelledBase;
  for (let depth = 0; depth < pointerDepth; depth++) {
    spelling += depth === 0 ? " *" : "*";
    parsed = new TypeInfo(
      spelling,
      abiBits,
      true,
      false,
      undefined,
      parsed,
    );
  }
  return parsed;
}

/** Resolve compatible CoreFoundation typedef constraints without coupling the generic solver. */
export function resolveCoreFoundationTypeConstraints(
  types: readonly TypeInfo[],
  pointerBits = 64,
): TypeInfo | undefined {
  const names = new Set(types.map((type) => type.name));
  if (
    names.has("CFTypeRef") &&
    Array.from(names).every((name) => CORE_FOUNDATION_REFERENCE_TYPES.has(name))
  ) {
    names.delete("CFTypeRef");
    if (names.size === 1) {
      return coreFoundationTypeInfo(names.values().next().value, pointerBits);
    }
  }
  if (
    names.size > 0 &&
    Array.from(names).every((name) =>
      name === "CFStringRef" || name === "CFMutableStringRef"
    )
  ) {
    return coreFoundationTypeInfo(
      names.has("CFMutableStringRef") ? "CFMutableStringRef" : "CFStringRef",
      pointerBits,
    );
  }
  return undefined;
}

/** Least common CoreFoundation reference type for control-flow joins. */
export function resolveCoreFoundationTypeJoin(
  types: readonly TypeInfo[],
  pointerBits = 64,
): TypeInfo | undefined {
  const names = new Set(types.map((type) => type.name));
  if (
    names.size === 0 ||
    !Array.from(names).every((name) =>
      CORE_FOUNDATION_REFERENCE_TYPES.has(name)
    )
  ) {
    return undefined;
  }
  if (
    Array.from(names).every((name) =>
      name === "CFStringRef" || name === "CFMutableStringRef"
    )
  ) {
    return coreFoundationTypeInfo("CFStringRef", pointerBits);
  }
  return coreFoundationTypeInfo("CFTypeRef", pointerBits);
}

export function coreFoundationArgumentConstantName(
  name: string,
  index: number,
  value: number,
): string | undefined {
  const info = coreFoundationCallInfo(name);
  if (info?.allocatorArguments?.includes(index) && value === 0) {
    return "kCFAllocatorDefault";
  }
  return info?.encodingArguments?.includes(index)
    ? STRING_ENCODINGS.get(value)
    : undefined;
}
