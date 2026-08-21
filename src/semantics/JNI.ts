// Authoritative, platform-independent JNI facts.
//
// JNI calls are unusual in C binaries: JNIEnv and JavaVM calls are indirect
// calls through fixed-layout function tables, while registered native methods
// carry JVM descriptors rather than C prototypes.  This module keeps the
// descriptor, type, and table-layout knowledge together without depending on
// the analysis or rendering layers.

import { TypeInfo } from "../ir/IR.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";
import { normalizeRuntimeSymbolName } from "./RuntimeSymbol.ts";

export type JNIInterfaceKind = "JNIEnv" | "JavaVM";
export type JNIConstantKind =
  | "boolean"
  | "release-mode"
  | "status"
  | "version";

export interface JNIParameterInfo {
  name: string;
  type: string;
}

/** r2-like function prototype shape used by the rest of the decompiler. */
export interface JNIPrototype {
  name: string;
  ret: string;
  args: JNIParameterInfo[];
}

export interface JNIMethodDescriptor {
  descriptor: string;
  /** JNI source types for the explicit Java parameters. */
  parameterTypes: string[];
  /** Alias useful to consumers that model a descriptor as parameters + return. */
  parameters: string[];
  returnType: string;
}

export interface JNINativeMethodOptions {
  isStatic?: boolean;
  /** Names for explicit Java parameters; implicit JNI parameters are excluded. */
  parameterNames?: readonly string[];
}

export interface JNINativeRegistration {
  name: string;
  descriptor: string;
}

export interface JNIDispatchCallInfo {
  /** Canonical analysis target, for example `JNIEnv.FindClass`. */
  name: string;
  interfaceKind: JNIInterfaceKind;
  member: string;
  /** Function-table index, independent of target pointer width. */
  slot: number;
  /** Offset for the target width requested by the lookup. */
  byteOffset: number;
  argumentCount: number;
  variadic?: boolean;
  returnType: string;
  parameters: JNIParameterInfo[];
  /** Argument indexes use the complete C prototype, including env/vm at zero. */
  argumentConstants?: Readonly<Record<number, JNIConstantKind>>;
}

interface JNIDispatchCatalogEntry {
  interfaceKind: JNIInterfaceKind;
  member: string;
  slot: number;
  variadic?: boolean;
  returnType: string;
  parameters: JNIParameterInfo[];
  argumentConstants?: Readonly<Record<number, JNIConstantKind>>;
}

interface DescriptorType {
  jniType: string;
  next: number;
  parameterUnits: number;
}

const PRIMITIVE_DESCRIPTOR_TYPES: Readonly<Record<string, string>> = {
  Z: "jboolean",
  B: "jbyte",
  C: "jchar",
  S: "jshort",
  I: "jint",
  J: "jlong",
  F: "jfloat",
  D: "jdouble",
};

const PRIMITIVE_ARRAY_TYPES: Readonly<Record<string, string>> = {
  Z: "jbooleanArray",
  B: "jbyteArray",
  C: "jcharArray",
  S: "jshortArray",
  I: "jintArray",
  J: "jlongArray",
  F: "jfloatArray",
  D: "jdoubleArray",
};

const SPECIAL_OBJECT_TYPES: Readonly<Record<string, string>> = {
  "java/lang/Class": "jclass",
  "java/lang/String": "jstring",
  "java/lang/Throwable": "jthrowable",
};

function validInternalClassName(name: string): boolean {
  // JVMS 4.2.1: an internal name is a slash-separated sequence of
  // unqualified names.  Keep the check deliberately syntax-only: '$' and
  // non-ASCII JVM names are valid even when a Java source compiler would not
  // normally produce them.
  return name.length > 0 &&
    !/[.;[\]()\s]/u.test(name) &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.includes("//");
}

function parseDescriptorFieldType(
  descriptor: string,
  start: number,
): DescriptorType | undefined {
  const tag = descriptor[start];
  const primitive = PRIMITIVE_DESCRIPTOR_TYPES[tag];
  if (primitive) {
    return {
      jniType: primitive,
      next: start + 1,
      parameterUnits: tag === "J" || tag === "D" ? 2 : 1,
    };
  }

  if (tag === "L") {
    const end = descriptor.indexOf(";", start + 1);
    if (end < 0) return undefined;
    const internalName = descriptor.slice(start + 1, end);
    if (!validInternalClassName(internalName)) return undefined;
    return {
      jniType: SPECIAL_OBJECT_TYPES[internalName] ?? "jobject",
      next: end + 1,
      parameterUnits: 1,
    };
  }

  if (tag !== "[") return undefined;
  let componentStart = start;
  while (descriptor[componentStart] === "[") componentStart++;
  const dimensions = componentStart - start;
  if (dimensions === 0 || dimensions > 255) return undefined;

  const component = parseDescriptorFieldType(descriptor, componentStart);
  if (!component) return undefined;
  const componentTag = descriptor[componentStart];
  return {
    // Only a one-dimensional primitive array has a primitive JNI array type.
    // Arrays of references and arrays-of-arrays use jobjectArray.
    jniType: dimensions === 1 && PRIMITIVE_ARRAY_TYPES[componentTag]
      ? PRIMITIVE_ARRAY_TYPES[componentTag]
      : "jobjectArray",
    next: component.next,
    parameterUnits: 1,
  };
}

/** Convert one complete JVM field descriptor to its JNI source type. */
export function parseJVMTypeDescriptor(
  descriptor: unknown,
): string | undefined {
  if (typeof descriptor !== "string" || descriptor.length === 0) {
    return undefined;
  }
  const parsed = parseDescriptorFieldType(descriptor, 0);
  return parsed?.next === descriptor.length ? parsed.jniType : undefined;
}

export const jvmDescriptorTypeToJNI = parseJVMTypeDescriptor;

/**
 * Strictly parse a complete JVM method descriptor and lower it to JNI types.
 * Invalid syntax, void parameters, trailing bytes, and over-deep arrays are
 * rejected instead of being partially recovered.
 */
export function parseJVMMethodDescriptor(
  descriptor: unknown,
): JNIMethodDescriptor | undefined {
  if (
    typeof descriptor !== "string" || descriptor.length < 3 ||
    descriptor[0] !== "("
  ) {
    return undefined;
  }

  const parameterTypes: string[] = [];
  let cursor = 1;
  let parameterUnits = 0;
  while (cursor < descriptor.length && descriptor[cursor] !== ")") {
    const parameter = parseDescriptorFieldType(descriptor, cursor);
    if (!parameter) return undefined;
    parameterTypes.push(parameter.jniType);
    parameterUnits += parameter.parameterUnits;
    if (parameterUnits > 255) return undefined;
    cursor = parameter.next;
  }
  if (descriptor[cursor] !== ")") return undefined;

  cursor++;
  let returnType: string;
  if (descriptor[cursor] === "V") {
    returnType = "void";
    cursor++;
  } else {
    const result = parseDescriptorFieldType(descriptor, cursor);
    if (!result) return undefined;
    returnType = result.jniType;
    cursor = result.next;
  }
  if (cursor !== descriptor.length) return undefined;

  return {
    descriptor,
    parameterTypes,
    parameters: [...parameterTypes],
    returnType,
  };
}

export const parseJNIMethodDescriptor = parseJVMMethodDescriptor;

/** Build the C prototype of a method registered through RegisterNatives. */
export function jniNativeMethodPrototype(
  name: string,
  descriptor: string,
  options: JNINativeMethodOptions | boolean = {},
): JNIPrototype | undefined {
  if (typeof name !== "string" || !name.trim()) return undefined;
  const parsed = parseJVMMethodDescriptor(descriptor);
  if (!parsed) return undefined;

  const normalizedOptions = typeof options === "boolean"
    ? { isStatic: options }
    : options;
  const parameterNames = normalizedOptions.parameterNames;
  if (
    parameterNames && parameterNames.length !== parsed.parameterTypes.length
  ) {
    return undefined;
  }

  const args: JNIParameterInfo[] = [
    { name: "env", type: "JNIEnv *" },
    normalizedOptions.isStatic
      ? { name: "clazz", type: "jclass" }
      : { name: "thiz", type: "jobject" },
  ];
  for (let index = 0; index < parsed.parameterTypes.length; index++) {
    const parameterName = parameterNames?.[index]?.trim();
    args.push({
      name: parameterName || `arg${index}`,
      type: parsed.parameterTypes[index],
    });
  }
  return { name: name.trim(), ret: parsed.returnType, args };
}

/** Object-shaped convenience wrapper for a JNINativeMethod registration. */
export function jniNativeRegistrationPrototype(
  method: JNINativeRegistration,
  options: JNINativeMethodOptions | boolean = {},
): JNIPrototype | undefined {
  if (!method || typeof method !== "object") return undefined;
  return jniNativeMethodPrototype(method.name, method.descriptor, options);
}

const JNI_REFERENCE_TYPES = new Set([
  "jarray",
  "jbooleanArray",
  "jbyteArray",
  "jcharArray",
  "jclass",
  "jdoubleArray",
  "jfieldID",
  "jfloatArray",
  "jintArray",
  "jlongArray",
  "jmethodID",
  "jobject",
  "jobjectArray",
  "jshortArray",
  "jstring",
  "jthrowable",
  "jweak",
]);

const JNI_SCALAR_BITS = new Map<string, number>([
  ["void", 0],
  ["jboolean", 8],
  ["jbyte", 8],
  ["jchar", 16],
  ["jshort", 16],
  ["jint", 32],
  ["jsize", 32],
  ["jfloat", 32],
  ["jlong", 64],
  ["jdouble", 64],
  ["jobjectRefType", 32],
]);

const JNI_OPAQUE_TYPES = new Set([
  "JNIEnv",
  "JavaVM",
  "JNINativeInterface",
  "JNIInvokeInterface",
  "JNINativeMethod",
  "JavaVMAttachArgs",
  "JavaVMInitArgs",
  "JavaVMOption",
  "jvalue",
]);

function unqualifiedBaseType(type: string): string {
  return type.replace(/\*/g, "")
    .replace(/\b(?:const|volatile|restrict|struct)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** True only for JNI-owned typedefs, not arbitrary fallback C spellings. */
export function isJNIType(type: unknown): boolean {
  if (typeof type !== "string") return false;
  const base = unqualifiedBaseType(type.trim());
  return JNI_REFERENCE_TYPES.has(base) ||
    (base !== "void" && JNI_SCALAR_BITS.has(base)) ||
    JNI_OPAQUE_TYPES.has(base);
}

function normalizedPointerBits(pointerBits: number): number {
  return Number.isInteger(pointerBits) && pointerBits > 0 &&
      pointerBits % 8 === 0
    ? pointerBits
    : 64;
}

/**
 * Parse a JNI/C catalog type while preserving public JNI typedef spellings.
 * JNI references and IDs remain pointer-like even though their source spelling
 * has no `*`, and every explicit pointer follows the selected target width.
 */
export function jniTypeInfo(
  type: unknown,
  pointerBits = 64,
): TypeInfo | undefined {
  if (typeof type !== "string") return undefined;
  const normalized = type.trim().replace(/\s+/g, " ");
  if (!normalized || normalized === "...") return undefined;
  const abiBits = normalizedPointerBits(pointerBits);

  const pointerDepth = (normalized.match(/\*/g) || []).length;
  const spelledBase = normalized.replace(/\*/g, "").trim();
  const unqualified = unqualifiedBaseType(spelledBase);

  let parsed: TypeInfo;
  if (JNI_REFERENCE_TYPES.has(unqualified)) {
    const pointeeName = unqualified === "jmethodID"
      ? "_jmethodID"
      : unqualified === "jfieldID"
      ? "_jfieldID"
      : unqualified === "jweak"
      ? "_jobject"
      : `_${unqualified}`;
    parsed = new TypeInfo(
      unqualified,
      abiBits,
      true,
      false,
      undefined,
      new TypeInfo(pointeeName, 0),
    );
  } else {
    const scalarBits = JNI_SCALAR_BITS.get(unqualified);
    parsed = scalarBits !== undefined
      ? new TypeInfo(unqualified, scalarBits)
      : typeInfoFromCType(unqualified) ?? new TypeInfo(unqualified, 0);
  }

  if (pointerDepth === 0) return parsed;
  let spelling = spelledBase;
  for (let depth = 0; depth < pointerDepth; depth++) {
    spelling += depth === 0 ? " *" : "*";
    parsed = new TypeInfo(spelling, abiBits, true, false, undefined, parsed);
  }
  return parsed;
}

function envEntry(
  slot: number,
  member: string,
  returnType: string,
  parameters: JNIParameterInfo[] = [],
  options: Pick<
    JNIDispatchCatalogEntry,
    "variadic" | "argumentConstants"
  > = {},
): JNIDispatchCatalogEntry {
  return {
    interfaceKind: "JNIEnv",
    member,
    slot,
    returnType,
    parameters: [{ name: "env", type: "JNIEnv *" }, ...parameters],
    ...options,
  };
}

function vmEntry(
  slot: number,
  member: string,
  returnType: string,
  parameters: JNIParameterInfo[] = [],
  options: Pick<
    JNIDispatchCatalogEntry,
    "variadic" | "argumentConstants"
  > = {},
): JNIDispatchCatalogEntry {
  return {
    interfaceKind: "JavaVM",
    member,
    slot,
    returnType,
    parameters: [{ name: "vm", type: "JavaVM *" }, ...parameters],
    ...options,
  };
}

const JNI_METHOD_RESULTS: ReadonlyArray<readonly [string, string]> = [
  ["Object", "jobject"],
  ["Boolean", "jboolean"],
  ["Byte", "jbyte"],
  ["Char", "jchar"],
  ["Short", "jshort"],
  ["Int", "jint"],
  ["Long", "jlong"],
  ["Float", "jfloat"],
  ["Double", "jdouble"],
  ["Void", "void"],
];

/** Build the adjacent variadic, va_list, and jvalue-array call slots. */
function methodCallFamily(
  firstSlot: number,
  prefix: "Call" | "CallNonvirtual" | "CallStatic",
): JNIDispatchCatalogEntry[] {
  const receiver = prefix === "CallStatic"
    ? [{ name: "clazz", type: "jclass" }]
    : prefix === "CallNonvirtual"
    ? [
      { name: "obj", type: "jobject" },
      { name: "clazz", type: "jclass" },
    ]
    : [{ name: "obj", type: "jobject" }];
  const fixed = [...receiver, { name: "methodID", type: "jmethodID" }];
  return JNI_METHOD_RESULTS.flatMap(([suffix, returnType], resultIndex) => {
    const slot = firstSlot + resultIndex * 3;
    const member = `${prefix}${suffix}Method`;
    return [
      envEntry(slot, member, returnType, fixed, { variadic: true }),
      envEntry(slot + 1, `${member}V`, returnType, [
        ...fixed,
        { name: "args", type: "va_list" },
      ]),
      envEntry(slot + 2, `${member}A`, returnType, [
        ...fixed,
        { name: "args", type: "const jvalue *" },
      ]),
    ];
  });
}

// Slot numbers are specified by jni.h's JNINativeInterface layout.  Keeping
// slots rather than 64-bit offsets makes the facts valid for every target ABI.
const DISPATCH_CATALOG: readonly JNIDispatchCatalogEntry[] = [
  envEntry(4, "GetVersion", "jint"),
  envEntry(5, "DefineClass", "jclass", [
    { name: "name", type: "const char *" },
    { name: "loader", type: "jobject" },
    { name: "buf", type: "const jbyte *" },
    { name: "bufLen", type: "jsize" },
  ]),
  envEntry(6, "FindClass", "jclass", [
    { name: "name", type: "const char *" },
  ]),
  envEntry(13, "Throw", "jint", [{ name: "obj", type: "jthrowable" }]),
  envEntry(14, "ThrowNew", "jint", [
    { name: "clazz", type: "jclass" },
    { name: "message", type: "const char *" },
  ]),
  envEntry(15, "ExceptionOccurred", "jthrowable"),
  envEntry(16, "ExceptionDescribe", "void"),
  envEntry(17, "ExceptionClear", "void"),
  envEntry(21, "NewGlobalRef", "jobject", [
    { name: "obj", type: "jobject" },
  ]),
  envEntry(22, "DeleteGlobalRef", "void", [
    { name: "globalRef", type: "jobject" },
  ]),
  envEntry(23, "DeleteLocalRef", "void", [
    { name: "localRef", type: "jobject" },
  ]),
  envEntry(24, "IsSameObject", "jboolean", [
    { name: "ref1", type: "jobject" },
    { name: "ref2", type: "jobject" },
  ]),
  envEntry(25, "NewLocalRef", "jobject", [
    { name: "ref", type: "jobject" },
  ]),
  envEntry(27, "AllocObject", "jobject", [
    { name: "clazz", type: "jclass" },
  ]),
  envEntry(28, "NewObject", "jobject", [
    { name: "clazz", type: "jclass" },
    { name: "methodID", type: "jmethodID" },
  ], { variadic: true }),
  envEntry(29, "NewObjectV", "jobject", [
    { name: "clazz", type: "jclass" },
    { name: "methodID", type: "jmethodID" },
    { name: "args", type: "va_list" },
  ]),
  envEntry(30, "NewObjectA", "jobject", [
    { name: "clazz", type: "jclass" },
    { name: "methodID", type: "jmethodID" },
    { name: "args", type: "const jvalue *" },
  ]),
  envEntry(31, "GetObjectClass", "jclass", [
    { name: "obj", type: "jobject" },
  ]),
  envEntry(32, "IsInstanceOf", "jboolean", [
    { name: "obj", type: "jobject" },
    { name: "clazz", type: "jclass" },
  ]),
  envEntry(33, "GetMethodID", "jmethodID", [
    { name: "clazz", type: "jclass" },
    { name: "name", type: "const char *" },
    { name: "signature", type: "const char *" },
  ]),
  ...methodCallFamily(34, "Call"),
  ...methodCallFamily(64, "CallNonvirtual"),
  envEntry(94, "GetFieldID", "jfieldID", [
    { name: "clazz", type: "jclass" },
    { name: "name", type: "const char *" },
    { name: "signature", type: "const char *" },
  ]),
  envEntry(95, "GetObjectField", "jobject", [
    { name: "obj", type: "jobject" },
    { name: "fieldID", type: "jfieldID" },
  ]),
  envEntry(104, "SetObjectField", "void", [
    { name: "obj", type: "jobject" },
    { name: "fieldID", type: "jfieldID" },
    { name: "value", type: "jobject" },
  ]),
  envEntry(113, "GetStaticMethodID", "jmethodID", [
    { name: "clazz", type: "jclass" },
    { name: "name", type: "const char *" },
    { name: "signature", type: "const char *" },
  ]),
  ...methodCallFamily(114, "CallStatic"),
  envEntry(144, "GetStaticFieldID", "jfieldID", [
    { name: "clazz", type: "jclass" },
    { name: "name", type: "const char *" },
    { name: "signature", type: "const char *" },
  ]),
  envEntry(163, "NewString", "jstring", [
    { name: "unicodeChars", type: "const jchar *" },
    { name: "len", type: "jsize" },
  ]),
  envEntry(164, "GetStringLength", "jsize", [
    { name: "string", type: "jstring" },
  ]),
  envEntry(165, "GetStringChars", "const jchar *", [
    { name: "string", type: "jstring" },
    { name: "isCopy", type: "jboolean *" },
  ]),
  envEntry(166, "ReleaseStringChars", "void", [
    { name: "string", type: "jstring" },
    { name: "chars", type: "const jchar *" },
  ]),
  envEntry(167, "NewStringUTF", "jstring", [
    { name: "bytes", type: "const char *" },
  ]),
  envEntry(168, "GetStringUTFLength", "jsize", [
    { name: "string", type: "jstring" },
  ]),
  envEntry(169, "GetStringUTFChars", "const char *", [
    { name: "string", type: "jstring" },
    { name: "isCopy", type: "jboolean *" },
  ]),
  envEntry(170, "ReleaseStringUTFChars", "void", [
    { name: "string", type: "jstring" },
    { name: "utf", type: "const char *" },
  ]),
  envEntry(171, "GetArrayLength", "jsize", [
    { name: "array", type: "jarray" },
  ]),
  envEntry(172, "NewObjectArray", "jobjectArray", [
    { name: "len", type: "jsize" },
    { name: "elementClass", type: "jclass" },
    { name: "initialElement", type: "jobject" },
  ]),
  envEntry(173, "GetObjectArrayElement", "jobject", [
    { name: "array", type: "jobjectArray" },
    { name: "index", type: "jsize" },
  ]),
  envEntry(174, "SetObjectArrayElement", "void", [
    { name: "array", type: "jobjectArray" },
    { name: "index", type: "jsize" },
    { name: "value", type: "jobject" },
  ]),
  envEntry(176, "NewByteArray", "jbyteArray", [
    { name: "len", type: "jsize" },
  ]),
  envEntry(184, "GetByteArrayElements", "jbyte *", [
    { name: "array", type: "jbyteArray" },
    { name: "isCopy", type: "jboolean *" },
  ]),
  envEntry(192, "ReleaseByteArrayElements", "void", [
    { name: "array", type: "jbyteArray" },
    { name: "elems", type: "jbyte *" },
    { name: "mode", type: "jint" },
  ], { argumentConstants: { 3: "release-mode" } }),
  envEntry(200, "GetByteArrayRegion", "void", [
    { name: "array", type: "jbyteArray" },
    { name: "start", type: "jsize" },
    { name: "len", type: "jsize" },
    { name: "buf", type: "jbyte *" },
  ]),
  envEntry(208, "SetByteArrayRegion", "void", [
    { name: "array", type: "jbyteArray" },
    { name: "start", type: "jsize" },
    { name: "len", type: "jsize" },
    { name: "buf", type: "const jbyte *" },
  ]),
  envEntry(215, "RegisterNatives", "jint", [
    { name: "clazz", type: "jclass" },
    { name: "methods", type: "const JNINativeMethod *" },
    { name: "nMethods", type: "jint" },
  ]),
  envEntry(216, "UnregisterNatives", "jint", [
    { name: "clazz", type: "jclass" },
  ]),
  envEntry(217, "MonitorEnter", "jint", [
    { name: "obj", type: "jobject" },
  ]),
  envEntry(218, "MonitorExit", "jint", [
    { name: "obj", type: "jobject" },
  ]),
  envEntry(219, "GetJavaVM", "jint", [
    { name: "vm", type: "JavaVM **" },
  ]),
  envEntry(222, "GetPrimitiveArrayCritical", "void *", [
    { name: "array", type: "jarray" },
    { name: "isCopy", type: "jboolean *" },
  ]),
  envEntry(223, "ReleasePrimitiveArrayCritical", "void", [
    { name: "array", type: "jarray" },
    { name: "carray", type: "void *" },
    { name: "mode", type: "jint" },
  ], { argumentConstants: { 3: "release-mode" } }),
  envEntry(226, "NewWeakGlobalRef", "jweak", [
    { name: "obj", type: "jobject" },
  ]),
  envEntry(227, "DeleteWeakGlobalRef", "void", [
    { name: "ref", type: "jweak" },
  ]),
  envEntry(228, "ExceptionCheck", "jboolean"),
  envEntry(229, "NewDirectByteBuffer", "jobject", [
    { name: "address", type: "void *" },
    { name: "capacity", type: "jlong" },
  ]),
  envEntry(230, "GetDirectBufferAddress", "void *", [
    { name: "buffer", type: "jobject" },
  ]),
  envEntry(231, "GetDirectBufferCapacity", "jlong", [
    { name: "buffer", type: "jobject" },
  ]),

  vmEntry(3, "DestroyJavaVM", "jint"),
  vmEntry(4, "AttachCurrentThread", "jint", [
    { name: "penv", type: "void **" },
    { name: "args", type: "void *" },
  ]),
  vmEntry(5, "DetachCurrentThread", "jint"),
  vmEntry(6, "GetEnv", "jint", [
    { name: "penv", type: "void **" },
    { name: "version", type: "jint" },
  ], { argumentConstants: { 2: "version" } }),
  vmEntry(7, "AttachCurrentThreadAsDaemon", "jint", [
    { name: "penv", type: "void **" },
    { name: "args", type: "void *" },
  ]),
];

const DISPATCH_BY_SLOT = new Map<string, JNIDispatchCatalogEntry>();
const DISPATCH_BY_NAME = new Map<string, JNIDispatchCatalogEntry>();
for (const entry of DISPATCH_CATALOG) {
  DISPATCH_BY_SLOT.set(`${entry.interfaceKind}:${entry.slot}`, entry);
  DISPATCH_BY_NAME.set(`${entry.interfaceKind}.${entry.member}`, entry);
}

function interfaceKindFromUnknown(
  value: unknown,
): JNIInterfaceKind | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/\s|\*/g, "");
  return compact === "JNIEnv" || compact === "JavaVM" ? compact : undefined;
}

function cloneDispatchInfo(
  entry: JNIDispatchCatalogEntry,
  pointerBits: number,
): JNIDispatchCallInfo {
  const bits = normalizedPointerBits(pointerBits);
  return {
    name: `${entry.interfaceKind}.${entry.member}`,
    interfaceKind: entry.interfaceKind,
    member: entry.member,
    slot: entry.slot,
    byteOffset: entry.slot * (bits / 8),
    argumentCount: entry.parameters.length,
    variadic: entry.variadic,
    returnType: entry.returnType,
    parameters: entry.parameters.map((parameter) => ({ ...parameter })),
    argumentConstants: entry.argumentConstants
      ? { ...entry.argumentConstants }
      : undefined,
  };
}

/** Resolve an indirect JNI call from its interface-table byte offset. */
export function jniDispatchCallAtOffset(
  interfaceKind: JNIInterfaceKind | string,
  byteOffset: number,
  pointerBits = 64,
): JNIDispatchCallInfo | undefined {
  const kind = interfaceKindFromUnknown(interfaceKind);
  if (
    !kind || !Number.isInteger(pointerBits) || pointerBits <= 0 ||
    pointerBits % 8 !== 0 || !Number.isInteger(byteOffset) || byteOffset < 0
  ) {
    return undefined;
  }
  const pointerBytes = pointerBits / 8;
  if (byteOffset % pointerBytes !== 0) return undefined;
  const slot = byteOffset / pointerBytes;
  const entry = DISPATCH_BY_SLOT.get(`${kind}:${slot}`);
  return entry ? cloneDispatchInfo(entry, pointerBits) : undefined;
}

/** Resolve a known member by table slot when the disassembler reports an index. */
export function jniDispatchCallAtSlot(
  interfaceKind: JNIInterfaceKind | string,
  slot: number,
  pointerBits = 64,
): JNIDispatchCallInfo | undefined {
  const kind = interfaceKindFromUnknown(interfaceKind);
  if (!kind || !Number.isInteger(slot) || slot < 0) return undefined;
  const entry = DISPATCH_BY_SLOT.get(`${kind}:${slot}`);
  return entry ? cloneDispatchInfo(entry, pointerBits) : undefined;
}

/** Resolve `JNIEnv.Member` or `JavaVM.Member` to catalog call facts. */
export function jniDispatchCallInfo(
  name: unknown,
  pointerBits = 64,
): JNIDispatchCallInfo | undefined {
  if (typeof name !== "string") return undefined;
  const normalized = name.trim().replace(/->/g, ".");
  const entry = DISPATCH_BY_NAME.get(normalized);
  return entry ? cloneDispatchInfo(entry, pointerBits) : undefined;
}

/** Alias emphasizing that table lookup decodes an indirect C JNI call. */
export const decodeJNICallTarget = jniDispatchCallAtOffset;

function prototypeFromDispatch(info: JNIDispatchCallInfo): JNIPrototype {
  const args = info.parameters.map((parameter) => ({ ...parameter }));
  if (info.variadic) args.push({ name: "...", type: "..." });
  return { name: info.name, ret: info.returnType, args };
}

export function jniDispatchPrototypeAtOffset(
  interfaceKind: JNIInterfaceKind | string,
  byteOffset: number,
  pointerBits = 64,
): JNIPrototype | undefined {
  const info = jniDispatchCallAtOffset(interfaceKind, byteOffset, pointerBits);
  return info ? prototypeFromDispatch(info) : undefined;
}

const ENTRY_POINT_PROTOTYPES: Readonly<Record<string, JNIPrototype>> = {
  JNI_OnLoad: {
    name: "JNI_OnLoad",
    ret: "jint",
    args: [
      { name: "vm", type: "JavaVM *" },
      { name: "reserved", type: "void *" },
    ],
  },
  JNI_OnUnload: {
    name: "JNI_OnUnload",
    ret: "void",
    args: [
      { name: "vm", type: "JavaVM *" },
      { name: "reserved", type: "void *" },
    ],
  },
  JNI_GetDefaultJavaVMInitArgs: {
    name: "JNI_GetDefaultJavaVMInitArgs",
    ret: "jint",
    args: [{ name: "args", type: "void *" }],
  },
  JNI_CreateJavaVM: {
    name: "JNI_CreateJavaVM",
    ret: "jint",
    args: [
      { name: "pvm", type: "JavaVM **" },
      { name: "penv", type: "void **" },
      { name: "args", type: "void *" },
    ],
  },
  JNI_GetCreatedJavaVMs: {
    name: "JNI_GetCreatedJavaVMs",
    ret: "jint",
    args: [
      { name: "vmBuf", type: "JavaVM **" },
      { name: "bufLen", type: "jsize" },
      { name: "nVMs", type: "jsize *" },
    ],
  },
};

export function normalizeJNIName(name: unknown): string {
  return typeof name === "string" ? normalizeRuntimeSymbolName(name) : "";
}

/** True for statically exported Java native entry points (short or long form). */
export function isJNIExportName(name: unknown): boolean {
  const normalized = normalizeJNIName(name);
  return /^Java_.+_.+/.test(normalized);
}

/** Look up a VM entry point such as JNI_OnLoad or JNI_CreateJavaVM. */
export function jniEntryPointPrototype(
  name: unknown,
): JNIPrototype | undefined {
  const normalized = normalizeJNIName(name);
  const prototype = ENTRY_POINT_PROTOTYPES[normalized];
  return prototype
    ? {
      name: prototype.name,
      ret: prototype.ret,
      args: prototype.args.map((argument) => ({ ...argument })),
    }
    : undefined;
}

/** Look up either a direct JNI entry point or a canonical dispatch member. */
export function jniPrototype(name: unknown): JNIPrototype | undefined {
  return jniEntryPointPrototype(name) ??
    (() => {
      const dispatch = jniDispatchCallInfo(name);
      return dispatch ? prototypeFromDispatch(dispatch) : undefined;
    })();
}

const BOOLEAN_CONSTANTS = new Map<number, string>([
  [0, "JNI_FALSE"],
  [1, "JNI_TRUE"],
]);
const RELEASE_MODE_CONSTANTS = new Map<number, string>([
  [1, "JNI_COMMIT"],
  [2, "JNI_ABORT"],
]);
const STATUS_CONSTANTS = new Map<number, string>([
  [0, "JNI_OK"],
  [-1, "JNI_ERR"],
  [-2, "JNI_EDETACHED"],
  [-3, "JNI_EVERSION"],
  [-4, "JNI_ENOMEM"],
  [-5, "JNI_EEXIST"],
  [-6, "JNI_EINVAL"],
]);
const VERSION_CONSTANTS = new Map<number, string>([
  [0x00010001, "JNI_VERSION_1_1"],
  [0x00010002, "JNI_VERSION_1_2"],
  [0x00010004, "JNI_VERSION_1_4"],
  [0x00010006, "JNI_VERSION_1_6"],
  [0x00010008, "JNI_VERSION_1_8"],
  [0x00090000, "JNI_VERSION_9"],
  [0x000a0000, "JNI_VERSION_10"],
  [0x00130000, "JNI_VERSION_19"],
  [0x00140000, "JNI_VERSION_20"],
  [0x00150000, "JNI_VERSION_21"],
  [0x00180000, "JNI_VERSION_24"],
]);

/** Resolve a numeric JNI constant when its semantic domain is known. */
export function jniConstantName(
  kind: JNIConstantKind,
  value: number,
): string | undefined {
  if (!Number.isInteger(value)) return undefined;
  switch (kind) {
    case "boolean":
      return BOOLEAN_CONSTANTS.get(value);
    case "release-mode":
      return RELEASE_MODE_CONSTANTS.get(value);
    case "status":
      return STATUS_CONSTANTS.get(value);
    case "version":
      return VERSION_CONSTANTS.get(value);
  }
}

/** Resolve a constant using a catalog parameter's declared semantic domain. */
export function jniArgumentConstantName(
  target: string,
  index: number,
  value: number,
): string | undefined {
  const kind = jniDispatchCallInfo(target)?.argumentConstants?.[index];
  return kind ? jniConstantName(kind, value) : undefined;
}
