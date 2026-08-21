// Swift runtime-call facts shared by analysis and AST cleanup. These names
// describe compiler/runtime plumbing, not Swift source syntax or rendering.

import { normalizeRuntimeSymbolName } from "./RuntimeSymbol.ts";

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
  return CALLS[normalizeRuntimeSymbolName(name)];
}

/** True for compiler-inserted Swift calls that are noise when standalone. */
export function isSwiftRuntimeNoiseCall(name: string): boolean {
  return swiftRuntimeCallInfo(name)?.standaloneNoise === true;
}
