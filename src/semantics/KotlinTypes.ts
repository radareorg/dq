// Kotlin source-level type, identifier and literal spellings.
//
// DEX metadata carries JVM descriptors and Java class names; Kotlin spells
// the same types differently (`Int`, `IntArray`, `Array<String>`, `Any`,
// `Unit`) and treats several java.lang / java.util classes as its own mapped
// types. Nullability is not encoded in descriptors; callers decide it from
// the Kotlin intrinsics they observe and pass it in.

import { parseCTypeShape } from "../types/CTypeParser.ts";
import { cSourceType } from "./CSourceTypes.ts";
import {
  javaSourceType,
  parseJavaDescriptorList,
  parseJavaMethodDescriptor,
} from "./JavaTypes.ts";
import { parseJVMType } from "./JVMDescriptors.ts";

const PRIMITIVES: Readonly<Record<string, string>> = {
  V: "Unit",
  Z: "Boolean",
  B: "Byte",
  C: "Char",
  S: "Short",
  I: "Int",
  J: "Long",
  F: "Float",
  D: "Double",
};

const PRIMITIVE_ARRAYS: Readonly<Record<string, string>> = {
  Z: "BooleanArray",
  B: "ByteArray",
  C: "CharArray",
  S: "ShortArray",
  I: "IntArray",
  J: "LongArray",
  F: "FloatArray",
  D: "DoubleArray",
};

/** Java class names Kotlin maps onto its own types. */
const MAPPED_CLASSES: Readonly<Record<string, string>> = {
  "java.lang.Object": "Any",
  "java.lang.String": "String",
  "java.lang.CharSequence": "CharSequence",
  "java.lang.Comparable": "Comparable<*>",
  "java.lang.Throwable": "Throwable",
  "java.lang.Exception": "Exception",
  "java.lang.RuntimeException": "RuntimeException",
  "java.lang.Error": "Error",
  "java.lang.IllegalArgumentException": "IllegalArgumentException",
  "java.lang.IllegalStateException": "IllegalStateException",
  "java.lang.NullPointerException": "NullPointerException",
  "java.lang.IndexOutOfBoundsException": "IndexOutOfBoundsException",
  "java.lang.UnsupportedOperationException": "UnsupportedOperationException",
  "java.lang.ArithmeticException": "ArithmeticException",
  "java.lang.ClassCastException": "ClassCastException",
  "java.lang.NumberFormatException": "NumberFormatException",
  "java.lang.Integer": "Int",
  "java.lang.Long": "Long",
  "java.lang.Short": "Short",
  "java.lang.Byte": "Byte",
  "java.lang.Character": "Char",
  "java.lang.Boolean": "Boolean",
  "java.lang.Float": "Float",
  "java.lang.Double": "Double",
  "java.lang.Number": "Number",
  "java.lang.Iterable": "Iterable<*>",
  "java.lang.Cloneable": "Cloneable",
  "java.lang.Enum": "Enum<*>",
  "java.lang.Class": "Class<*>",
  "java.lang.Runnable": "Runnable",
  "java.lang.StringBuilder": "StringBuilder",
  "java.util.List": "List<*>",
  "java.util.ArrayList": "ArrayList<*>",
  "java.util.Collection": "Collection<*>",
  "java.util.Set": "Set<*>",
  "java.util.HashSet": "HashSet<*>",
  "java.util.Map": "Map<*, *>",
  "java.util.HashMap": "HashMap<*, *>",
  "java.util.Iterator": "Iterator<*>",
  "java.util.Map$Entry": "Map.Entry<*, *>",
  "kotlin.Unit": "Unit",
  "kotlin.Pair": "Pair<*, *>",
  "kotlin.Triple": "Triple<*, *, *>",
  "kotlin.Lazy": "Lazy<*>",
  "kotlin.ranges.IntRange": "IntRange",
  "kotlin.ranges.IntProgression": "IntProgression",
  "kotlin.jvm.functions.Function0": "() -> Any?",
  "kotlin.jvm.functions.Function1": "(Any?) -> Any?",
  "kotlin.jvm.functions.Function2": "(Any?, Any?) -> Any?",
};

/** Kotlin hard and soft keywords that need backticks as identifiers. */
const KOTLIN_KEYWORDS = new Set([
  "as",
  "break",
  "class",
  "continue",
  "do",
  "else",
  "false",
  "for",
  "fun",
  "if",
  "in",
  "interface",
  "is",
  "null",
  "object",
  "package",
  "return",
  "super",
  "this",
  "throw",
  "true",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "when",
  "while",
]);

/** Kotlin spelling for a JVM descriptor, Java class name, or C type. */
export function kotlinSourceType(name?: string, nullable = false): string {
  const base = kotlinBaseType(name);
  if (!nullable || base === "Unit" || base.endsWith("?")) return base;
  return `${base}?`;
}

function kotlinBaseType(name?: string): string {
  if (!name) return "Any";
  let text = name.trim();
  if (!text) return "Any";

  const descriptor = parseJVMType(text, { allowVoid: true });
  if (descriptor?.dimensions) {
    const element = text.slice(1);
    if (descriptor.dimensions === 1 && PRIMITIVE_ARRAYS[descriptor.tag]) {
      return PRIMITIVE_ARRAYS[descriptor.tag];
    }
    return `Array<${kotlinBaseType(element)}>`;
  }
  if (descriptor) {
    return descriptor.internalName
      ? kotlinClassName(descriptor.internalName.replace(/\//g, "."))
      : PRIMITIVES[descriptor.tag];
  }
  const javaArray = text.match(/^(.*)\[\]$/);
  if (javaArray) {
    const element = javaArray[1].trim();
    const descriptor = Object.entries(PRIMITIVES).find(([, spelled]) =>
      spelled.toLowerCase() === element
    )?.[0];
    if (descriptor && PRIMITIVE_ARRAYS[descriptor]) {
      return PRIMITIVE_ARRAYS[descriptor];
    }
    return `Array<${kotlinBaseType(element)}>`;
  }
  const directScalar = cSourceType(text, "kotlin");
  if (directScalar) return directScalar;
  const cType = parseCTypeShape(text)!;
  if (cType.arraySuffix) return `Array<${kotlinBaseType(cType.rawBase)}>`;
  if (cType.pointerDepth) {
    return cType.rawBase === "char" ? "String" : "Any";
  }
  const cleaned = cType.unqualifiedBase;
  const scalar = cSourceType(cleaned, "kotlin");
  if (scalar) return scalar;
  if (/^[A-Za-z_$][A-Za-z0-9_$.]*$/u.test(cleaned)) {
    return kotlinClassName(cleaned);
  }
  return "Any";
}

/** Map a dotted Java class name to its Kotlin spelling. */
export function kotlinClassName(qualified: string): string {
  const mapped = MAPPED_CLASSES[qualified];
  if (mapped) return mapped;
  const simple = MAPPED_CLASSES[`java.lang.${qualified}`];
  if (simple && !qualified.includes(".")) return simple;
  // Nested classes are `Outer.Inner` in Kotlin; `$` only appears in JVM names.
  return qualified
    .split(".")
    .map((part) =>
      part.split("$").filter(Boolean).map(kotlinIdentifier).join(".")
    )
    .join(".");
}

/** Sanitize one identifier; reserved or invalid names are backticked. */
export function kotlinIdentifier(raw: string | undefined): string {
  const text = String(raw || "unnamed");
  if (KOTLIN_KEYWORDS.has(text)) return `\`${text}\``;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return text;
  const stripped = text.replace(/[`\r\n]/g, "");
  return stripped ? `\`${stripped}\`` : "unnamed";
}

/** Kotlin string literal: `$` starts a template and must be escaped. */
export function kotlinStringLiteral(text: string): string {
  let out = '"';
  for (const ch of text) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "$":
        out += "\\$";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\b":
        out += "\\b";
        break;
      default: {
        const code = ch.codePointAt(0) ?? 0;
        out += code < 0x20 || (code >= 0x7f && code <= 0x9f)
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : ch;
      }
    }
  }
  return out + '"';
}

/** Kotlin character literal for a UTF-16 code unit. */
export function kotlinCharLiteral(code: number): string {
  switch (code) {
    case 0x27:
      return "'\\''";
    case 0x5c:
      return "'\\\\'";
    case 0x0a:
      return "'\\n'";
    case 0x0d:
      return "'\\r'";
    case 0x09:
      return "'\\t'";
    case 0x08:
      return "'\\b'";
    case 0x00:
      return "'\\u0000'";
  }
  if (code >= 0x20 && code < 0x7f) return `'${String.fromCharCode(code)}'`;
  return `'\\u${code.toString(16).padStart(4, "0")}'`;
}

/** True for descriptors of JVM reference types (objects and arrays). */
export function isReferenceDescriptor(descriptor: string | undefined): boolean {
  return !!descriptor &&
    (descriptor.startsWith("L") || descriptor.startsWith("["));
}

/** True when a descriptor or Java/C spelling denotes a reference type. */
export function isReferenceTypeName(type: string | undefined): boolean {
  if (!type) return false;
  if (isReferenceDescriptor(type)) return true;
  if (
    /^(?:int|long|short|byte|char|boolean|float|double|void|I|J|S|B|C|Z|F|D|V)$/
      .test(type)
  ) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$.]*(?:\[\])*$/.test(type) &&
    !/^(?:int|uint|size|ssize)/.test(type);
}

/** Kotlin primitive spelling for a scalar Java/C type name, else undefined. */
export function kotlinScalarType(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const spelled = kotlinBaseType(name);
  return [
      "Boolean",
      "Byte",
      "Char",
      "Short",
      "Int",
      "Long",
      "Float",
      "Double",
    ].includes(spelled)
    ? spelled
    : undefined;
}

/** Names of kotlin.jvm.internal.Intrinsics helpers with their meaning. */
export type KotlinIntrinsic =
  | { kind: "check-parameter" }
  | { kind: "check-expression" }
  | { kind: "check-not-null" }
  | { kind: "check-field" }
  | { kind: "are-equal" }
  | { kind: "string-plus" }
  | { kind: "compare" }
  | { kind: "throw-uninitialized" }
  | { kind: "throw-npe" }
  | { kind: "other" };

/** Classify a `kotlin.jvm.internal.Intrinsics` method by name. */
export function kotlinIntrinsic(
  owner: string,
  name: string,
): KotlinIntrinsic | undefined {
  if (owner !== "kotlin.jvm.internal.Intrinsics") return undefined;
  switch (name) {
    case "checkNotNullParameter":
    case "checkParameterIsNotNull":
      return { kind: "check-parameter" };
    case "checkNotNullExpressionValue":
    case "checkExpressionValueIsNotNull":
    case "checkReturnedValueIsNotNull":
      return { kind: "check-expression" };
    case "checkNotNull":
      return { kind: "check-not-null" };
    case "checkFieldIsNotNull":
    case "checkHasClass":
      return { kind: "check-field" };
    case "areEqual":
      return { kind: "are-equal" };
    case "stringPlus":
      return { kind: "string-plus" };
    case "compare":
      return { kind: "compare" };
    case "throwUninitializedPropertyAccessException":
    case "throwUninitializedProperty":
      return { kind: "throw-uninitialized" };
    case "throwNpe":
    case "throwJavaNpe":
      return { kind: "throw-npe" };
    default:
      return { kind: "other" };
  }
}

/**
 * kotlin.* facade functions that are plain top-level functions rather than
 * extension functions on their first argument.
 */
const KOTLIN_TOP_LEVEL_FUNCTIONS = new Set([
  "listOf",
  "mutableListOf",
  "arrayListOf",
  "setOf",
  "mutableSetOf",
  "hashSetOf",
  "linkedSetOf",
  "sortedSetOf",
  "mapOf",
  "mutableMapOf",
  "hashMapOf",
  "linkedMapOf",
  "sortedMapOf",
  "arrayOf",
  "arrayOfNulls",
  "intArrayOf",
  "longArrayOf",
  "doubleArrayOf",
  "floatArrayOf",
  "booleanArrayOf",
  "charArrayOf",
  "byteArrayOf",
  "shortArrayOf",
  "emptyList",
  "emptySet",
  "emptyMap",
  "emptyArray",
  "lazy",
  "lazyOf",
  "require",
  "requireNotNull",
  "check",
  "checkNotNull",
  "error",
  "TODO",
  "println",
  "print",
  "repeat",
  "run",
  "with",
  "synchronized",
  "maxOf",
  "minOf",
  "enumValues",
  "enumValueOf",
  "buildString",
  "buildList",
  "buildMap",
  "buildSet",
  "assert",
  "sequenceOf",
  "listOfNotNull",
  "setOfNotNull",
  "mapOfNotNull",
  "compareValues",
  "compareBy",
  "compareByDescending",
  "collectionSizeOrDefault",
  "stringPlus",
  "toString",
  "hashCode",
]);

/** Kotlin stdlib facade classes (`kotlin.collections.CollectionsKt`, ...). */
export function isKotlinFacadeClass(owner: string): boolean {
  return /^kotlin\.(?:[a-z.]+\.)?[A-Z][A-Za-z0-9]*Kt(?:__[A-Za-z0-9_]+)?$/.test(
    owner,
  );
}

/** True when a `*Kt` facade method is a top-level (non-extension) function. */
export function isKotlinTopLevelFunction(name: string): boolean {
  return KOTLIN_TOP_LEVEL_FUNCTIONS.has(name);
}

export function isKotlinSyntheticMethod(name: string): boolean {
  return /\$default$|^access\$|\$lambda\$|^\$r8\$lambda\$|^\$\$|^lambda\$/.test(
    name,
  );
}

/** Kotlin infix spellings of stdlib range and progression builders. */
export function kotlinInfixFunction(name: string): string | undefined {
  switch (name) {
    case "until":
    case "downTo":
    case "step":
    case "rangeTo":
    case "to":
    case "shl":
    case "shr":
    case "ushr":
    case "and":
    case "or":
    case "xor":
      return name;
    default:
      return undefined;
  }
}

/** Boxing helpers whose Kotlin spelling is the plain value. */
export function kotlinBoxingCall(
  owner: string,
  name: string,
): "box" | "unbox" | undefined {
  const boxed = [
    "java.lang.Integer",
    "java.lang.Long",
    "java.lang.Short",
    "java.lang.Byte",
    "java.lang.Character",
    "java.lang.Boolean",
    "java.lang.Float",
    "java.lang.Double",
  ];
  if (boxed.includes(owner) && name === "valueOf") return "box";
  if (
    (boxed.includes(owner) || owner === "java.lang.Number") &&
    /^(?:int|long|short|byte|char|boolean|float|double)Value$/.test(name)
  ) return "unbox";
  return undefined;
}

/** Upcasts Kotlin performs implicitly (`String` to `CharSequence`). */
export function isKotlinUpcast(target: string, source: string): boolean {
  const base = target.replace(/<.*>$/, "").replace(/\?$/, "");
  const sourceBase = source.replace(/<.*>$/, "").replace(/\?$/, "");
  if (base === sourceBase || base === "Any") return true;
  if (
    base === "Throwable" && /(?:Exception|Error|Throwable)$/.test(sourceBase)
  ) return true;
  if (base === "Exception" && /Exception$/.test(sourceBase)) return true;
  if (
    base === "RuntimeException" &&
    /^(?:IllegalArgumentException|IllegalStateException|NullPointerException|ArithmeticException|ClassCastException|IndexOutOfBoundsException|UnsupportedOperationException|NumberFormatException)$/
      .test(sourceBase)
  ) return true;
  const supertypes: Record<string, string[]> = {
    String: ["CharSequence", "Comparable"],
    ArrayList: ["List", "Collection", "Iterable", "MutableList"],
    LinkedList: ["List", "Collection", "Iterable", "MutableList"],
    List: ["Collection", "Iterable"],
    Collection: ["Iterable"],
    HashMap: ["Map", "MutableMap"],
    HashSet: ["Set", "Collection", "Iterable", "MutableSet"],
    Set: ["Collection", "Iterable"],
    IntRange: ["IntProgression", "Iterable"],
    Int: ["Number", "Comparable"],
    Long: ["Number", "Comparable"],
    Double: ["Number", "Comparable"],
    Float: ["Number", "Comparable"],
    StringBuilder: ["CharSequence", "Appendable"],
  };
  return (supertypes[sourceBase] ?? []).includes(base);
}

/** Split `pkg.Outer$Inner` into its Kotlin outer and nested parts. */
export function kotlinSimpleName(qualified: string): string {
  const leaf = qualified.split(".").pop() || qualified;
  return leaf.split("$").filter(Boolean).map(kotlinIdentifier).join(".");
}

/** Kotlin parameter and return types of a DEX method descriptor. */
export function kotlinMethodTypes(raw: string | undefined): {
  owner: string;
  name: string;
  parameterDescriptors: string[];
  parameterTypes: string[];
  returnDescriptor: string;
  returnType: string;
} | undefined {
  const method = parseJavaMethodDescriptor(raw);
  if (!method) return undefined;
  return {
    owner: method.owner,
    name: method.name,
    parameterDescriptors: method.parameterDescriptors,
    parameterTypes: method.parameterDescriptors.map((descriptor) =>
      kotlinSourceType(descriptor)
    ),
    returnDescriptor: method.returnDescriptor,
    returnType: kotlinSourceType(method.returnDescriptor),
  };
}

export { javaSourceType, parseJavaDescriptorList };
