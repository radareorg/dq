// Swift runtime-call facts shared by analysis and AST cleanup. These names
// describe compiler/runtime plumbing, not Swift source syntax or rendering.

import {
  arcOperandRegister,
  normalizeRuntimeSymbolName,
} from "./RuntimeSymbol.ts";

export {
  normalizeRuntimeSymbolName as normalizeSwiftRuntimeName,
} from "./RuntimeSymbol.ts";

export type SwiftRuntimeCallCategory =
  | "reference-counting"
  | "exclusivity"
  | "metadata";

export interface SwiftRuntimeCallInfo {
  name: string;
  category: SwiftRuntimeCallCategory;
  /** Safe to elide only when the call result is not consumed. */
  standaloneNoise: boolean;
}

const CALLS: Readonly<Record<string, SwiftRuntimeCallInfo>> = Object.freeze({
  swift_retain: runtimeCall("swift_retain", "reference-counting"),
  swift_release: runtimeCall("swift_release", "reference-counting"),
  swift_bridgeObjectRetain: runtimeCall(
    "swift_bridgeObjectRetain",
    "reference-counting",
  ),
  swift_bridgeObjectRelease: runtimeCall(
    "swift_bridgeObjectRelease",
    "reference-counting",
  ),
  swift_unknownObjectRetain: runtimeCall(
    "swift_unknownObjectRetain",
    "reference-counting",
  ),
  swift_unknownObjectRelease: runtimeCall(
    "swift_unknownObjectRelease",
    "reference-counting",
  ),
  swift_beginAccess: runtimeCall("swift_beginAccess", "exclusivity"),
  swift_endAccess: runtimeCall("swift_endAccess", "exclusivity"),
  swift_instantiateConcreteTypeFromMangledName: runtimeCall(
    "swift_instantiateConcreteTypeFromMangledName",
    "metadata",
  ),
  swift_getWitnessTable: runtimeCall("swift_getWitnessTable", "metadata"),
  swift_getGenericMetadata: runtimeCall("swift_getGenericMetadata", "metadata"),
});

function runtimeCall(
  name: string,
  category: SwiftRuntimeCallCategory,
): SwiftRuntimeCallInfo {
  return Object.freeze({ name, category, standaloneNoise: true });
}

export function swiftRuntimeCallInfo(
  name: string,
): SwiftRuntimeCallInfo | undefined {
  const normalized = normalizeRuntimeSymbolName(name);
  if (normalized.startsWith("swift_") && arcOperandRegister(normalized)) {
    return runtimeCall(normalized, "reference-counting");
  }
  return CALLS[normalized];
}

/** True for compiler-inserted Swift calls that are noise when standalone. */
export function isSwiftRuntimeNoiseCall(name: string): boolean {
  return swiftRuntimeCallInfo(name)?.standaloneNoise === true;
}

/**
 * Value witness table fields by byte offset on 64-bit targets: the table
 * sits one word before a type's metadata and its function entries copy,
 * move and destroy values of that type.
 */
const VALUE_WITNESS_FIELDS_64: Readonly<Record<number, string>> = Object
  .freeze({
    0: "initializeBufferWithCopyOfBuffer",
    8: "destroy",
    16: "initializeWithCopy",
    24: "assignWithCopy",
    32: "initializeWithTake",
    40: "assignWithTake",
    48: "getEnumTagSinglePayload",
    56: "storeEnumTagSinglePayload",
    64: "size",
    72: "stride",
    80: "flags",
    84: "extraInhabitantCount",
    88: "getEnumTag",
    96: "destructiveProjectEnumData",
    104: "destructiveInjectEnumTag",
  });

/** Name of the value witness at `offset`, or undefined. */
export function swiftValueWitnessField(
  offset: number,
  pointerBits = 64,
): string | undefined {
  return pointerBits === 64 ? VALUE_WITNESS_FIELDS_64[offset] : undefined;
}

/** Type named by a demangled metadata accessor call target. */
export function swiftMetadataAccessorType(
  callee: string,
): string | undefined {
  const m = callee.replace(/^(?:sym\.(?:imp\.)?|imp\.)/, "").match(
    /^(.+)\.metadataAccessor$/,
  );
  if (!m) return undefined;
  const parts = m[1].split(".");
  // Drop the module: `Foundation.Calendar` reads as `Calendar`.
  return parts.length > 1 ? parts.slice(1).join(".") : parts[0];
}

/**
 * Type named by a metadata demangling-cache symbol, as radare2 spells it
 * (`demangling_cache_variable_for_type_metadata_for_Foundation.Date_`) or as
 * the Swift demangler names it (`Foundation.Date.demanglingCache`).
 */
export function swiftMetadataCacheType(name: string): string | undefined {
  const bare = name.replace(/^(?:sym\.(?:imp\.)?|reloc\.|obj\.)/, "");
  const type = bare.match(/type_metadata_for_(.+?)_*$/)?.[1] ??
    bare.match(/^(.+)\.demanglingCache$/)?.[1];
  if (!type || /[\s(]/.test(type)) return undefined;
  const parts = type.split(".");
  return parts.length > 1 ? parts.slice(1).join(".") : parts[0];
}
