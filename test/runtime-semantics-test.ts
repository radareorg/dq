// Direct tests for language-runtime classification shared by AST consumers.

import { isObjectiveCMessageSend } from "../src/semantics/ObjectiveCMessage.ts";
import {
  isObjectiveCARCNoiseCall,
  normalizeObjectiveCRuntimeName,
} from "../src/semantics/ObjectiveCRuntime.ts";
import { normalizeRuntimeSymbolName } from "../src/semantics/RuntimeSymbol.ts";
import {
  isSwiftRuntimeNoiseCall,
  normalizeSwiftRuntimeName,
  swiftRuntimeCallInfo,
} from "../src/semantics/SwiftRuntime.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "runtime symbols normalize r2 flags and Mach-O underscores",
  normalizeRuntimeSymbolName("reloc.__CFStringGetLength") ===
      "CFStringGetLength" &&
    normalizeRuntimeSymbolName("loc.__swift_beginAccess") ===
      "swift_beginAccess",
);

assert(
  "Swift runtime names normalize r2 flags and Mach-O underscores",
  normalizeSwiftRuntimeName(
    "sym.imp.___swift_instantiateConcreteTypeFromMangledName",
  ) === "swift_instantiateConcreteTypeFromMangledName",
);
assert(
  "Swift ARC calls carry reference-counting facts",
  swiftRuntimeCallInfo("reloc._swift_bridgeObjectRetain")?.category ===
    "reference-counting",
);
assert(
  "Swift exclusivity calls are standalone runtime noise",
  swiftRuntimeCallInfo("imp.__swift_beginAccess")?.category === "exclusivity" &&
    isSwiftRuntimeNoiseCall("imp.__swift_beginAccess"),
);
assert(
  "Swift metadata calls are standalone runtime noise",
  swiftRuntimeCallInfo("sym._swift_getWitnessTable")?.category === "metadata" &&
    isSwiftRuntimeNoiseCall("sym._swift_getWitnessTable"),
);
assert(
  "ordinary Swift-prefixed functions are not runtime noise",
  !isSwiftRuntimeNoiseCall("swift_userFunction"),
);
assert(
  "Objective-C ARC names share Objective-C runtime normalization",
  isObjectiveCARCNoiseCall("sym.imp._objc_autoreleaseReturnValue") &&
    isObjectiveCARCNoiseCall("objc.release") &&
    normalizeObjectiveCRuntimeName("reloc._objc.release") === "objc_release",
);
assert(
  "Objective-C dispatch is not classified as ARC noise",
  isObjectiveCMessageSend("objc.msgSend") &&
    !isObjectiveCARCNoiseCall("objc.msgSend"),
);
import { arcOperandRegister } from "../src/semantics/RuntimeSymbol.ts";
assert(
  "register ARC helpers use their named argument",
  arcOperandRegister("sym.imp._swift_release_x21") === "x21" &&
    isSwiftRuntimeNoiseCall("swift_release_x21") &&
    isObjectiveCARCNoiseCall("objc_release_x19"),
);
assert(
  "ARC classification is exact",
  !arcOperandRegister("swift_release_x32") &&
    !arcOperandRegister("swift_retain_x1_more") &&
    !isSwiftRuntimeNoiseCall("objc_release_x19"),
);
