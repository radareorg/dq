// CoreFoundation API facts retain their public source types while exposing
// the r2-like prototype shape consumed by the analysis pipeline.

import {
  coreFoundationCallInfo,
  coreFoundationPrototype,
  coreFoundationTypeInfo,
  normalizeCoreFoundationName,
  resolveCoreFoundationTypeConstraints,
  resolveCoreFoundationTypeJoin,
} from "../src/semantics/CoreFoundation.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "CoreFoundation import names normalize before lookup",
  normalizeCoreFoundationName("sym.imp._CFStringGetLength") ===
    "CFStringGetLength",
);

const getCString = coreFoundationCallInfo("sym.imp.CFStringGetCString")!;
assert(
  "CFStringGetCString carries its exact source prototype",
  getCString.returnType === "Boolean" &&
    getCString.parameters.map((parameter) => parameter.type).join(",") ===
      "CFStringRef,char *,CFIndex,CFStringEncoding",
);

assert(
  "CoreFoundation creation calls retain semantic reference return types",
  coreFoundationCallInfo("CFStringCreateCopy")?.returnType === "CFStringRef" &&
    coreFoundationCallInfo("CFStringCreateMutable")?.returnType ===
      "CFMutableStringRef" &&
    coreFoundationCallInfo("CFStringCreateArrayBySeparatingStrings")
        ?.returnType === "CFArrayRef",
);
assert(
  "CoreFoundation ownership calls carry their exact one-argument prototypes",
  coreFoundationPrototype("CFRetain")?.ret === "CFTypeRef" &&
    coreFoundationPrototype("CFRetain")?.args[0].type === "CFTypeRef" &&
    coreFoundationPrototype("CFRelease")?.ret === "void" &&
    coreFoundationPrototype("CFRelease")?.args.length === 1,
);
assert(
  "CoreFoundation scalar return typedefs are not flattened",
  coreFoundationCallInfo("CFStringCompare")?.returnType ===
      "CFComparisonResult" &&
    coreFoundationCallInfo("CFStringGetLength")?.returnType === "CFIndex" &&
    coreFoundationCallInfo("CFStringHasPrefix")?.returnType === "Boolean",
);

const getCStringPtr = coreFoundationPrototype(
  "reloc._CFStringGetCStringPtr",
)!;
assert(
  "prototype helper returns normalized r2-like metadata",
  getCStringPtr.name === "CFStringGetCStringPtr" &&
    getCStringPtr.ret === "const char *" &&
    getCStringPtr.args.length === 2 &&
    getCStringPtr.args[0].name === "theString" &&
    getCStringPtr.args[0].type === "CFStringRef" &&
    getCStringPtr.args[1].type === "CFStringEncoding",
);

const appendFormat = coreFoundationPrototype("CFStringAppendFormat")!;
assert(
  "variadic prototypes use the conventional r2 ellipsis argument",
  appendFormat.args.at(-1)?.name === "..." &&
    appendFormat.args.at(-1)?.type === "...",
);

const substringInfo = coreFoundationCallInfo(
  "CFStringCreateWithSubstring",
)!;
const substringPrototype = coreFoundationPrototype(
  "CFStringCreateWithSubstring",
)!;
assert(
  "aggregate ABI slots collapse to one source-level prototype parameter",
  substringInfo.argumentCount === 4 &&
    substringPrototype.args.length === 3 &&
    substringPrototype.args[2].type === "CFRange",
);

getCStringPtr.args[0].type = "changed";
assert(
  "prototype results do not expose mutable catalog storage",
  coreFoundationPrototype("CFStringGetCStringPtr")?.args[0].type ===
    "CFStringRef",
);
assert(
  "unknown functions have no invented prototype",
  coreFoundationPrototype("CFStringDoesNotExist") === undefined,
);

for (
  const spelling of [
    "CFAllocatorRef",
    "CFArrayRef",
    "CFDictionaryRef",
    "CFMutableStringRef",
    "CFStringRef",
    "CFTypeRef",
  ]
) {
  const type = coreFoundationTypeInfo(spelling)!;
  assert(
    `${spelling} remains a pointer-like public typedef`,
    type.name === spelling && type.size === 64 && type.isPointer,
  );
}

const indexType = coreFoundationTypeInfo("CFIndex")!;
const encodingType = coreFoundationTypeInfo("CFStringEncoding")!;
const booleanType = coreFoundationTypeInfo("Boolean")!;
assert(
  "known CoreFoundation scalar typedef widths are retained",
  indexType.name === "CFIndex" && indexType.size === 64 &&
    encodingType.name === "CFStringEncoding" && encodingType.size === 32 &&
    booleanType.name === "Boolean" && booleanType.size === 8,
);

const ordinaryPointer = coreFoundationTypeInfo("char *")!;
assert(
  "non-CoreFoundation types fall back to the shared C type parser",
  ordinaryPointer.name === "char *" && ordinaryPointer.isPointer,
);
const constPointer = coreFoundationTypeInfo("const char *")!;
assert(
  "CoreFoundation prototypes preserve const-qualified pointer spelling",
  constPointer.name === "const char *" && constPointer.isPointer,
);
const narrowReference = coreFoundationTypeInfo("CFStringRef", 32)!;
const narrowIndex = coreFoundationTypeInfo("CFIndex", 32)!;
const narrowDoublePointer = coreFoundationTypeInfo("char **", 32)!;
const uniCharPointer = coreFoundationTypeInfo("const UniChar *")!;
assert(
  "CoreFoundation ABI-sized types follow the target pointer width",
  narrowReference.size === 32 && narrowReference.isPointer &&
    narrowIndex.size === 32 && narrowDoublePointer.size === 32 &&
    narrowDoublePointer.underlyingType?.size === 32,
);
assert(
  "semantic pointer pointees retain their scalar type widths",
  uniCharPointer.name === "const UniChar *" &&
    uniCharPointer.underlyingType?.name === "UniChar" &&
    uniCharPointer.underlyingType?.size === 16,
);
assert(
  "mutable and immutable CFString constraints resolve to the compatible subtype",
  resolveCoreFoundationTypeConstraints([
    coreFoundationTypeInfo("CFStringRef")!,
    coreFoundationTypeInfo("CFMutableStringRef")!,
  ])?.name === "CFMutableStringRef",
);
assert(
  "generic CFTypeRef constraints preserve a more specific reference type",
  resolveCoreFoundationTypeConstraints([
        coreFoundationTypeInfo("CFTypeRef")!,
        coreFoundationTypeInfo("CFStringRef")!,
      ])?.name === "CFStringRef" &&
    resolveCoreFoundationTypeConstraints([
        coreFoundationTypeInfo("CFTypeRef")!,
        coreFoundationTypeInfo("CFStringRef")!,
        coreFoundationTypeInfo("CFMutableStringRef")!,
      ])?.name === "CFMutableStringRef",
);
assert(
  "CoreFoundation value joins choose a safe common reference supertype",
  resolveCoreFoundationTypeJoin([
        coreFoundationTypeInfo("CFStringRef")!,
        coreFoundationTypeInfo("CFMutableStringRef")!,
      ])?.name === "CFStringRef" &&
    resolveCoreFoundationTypeJoin([
        coreFoundationTypeInfo("CFTypeRef")!,
        coreFoundationTypeInfo("CFStringRef")!,
      ])?.name === "CFTypeRef",
);
assert(
  "ellipsis is not treated as a value type",
  coreFoundationTypeInfo("...") === undefined,
);
