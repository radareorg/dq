export type CSourceDialect = "java" | "kotlin" | "csharp" | "dart" | "swift";

const DIALECTS: readonly CSourceDialect[] = [
  "java",
  "kotlin",
  "csharp",
  "dart",
  "swift",
];
const TYPES: Readonly<Record<string, readonly (string | undefined)[]>> = {
  void: ["void", "Unit", "void", "void", "Void"],
  bool: ["boolean", "Boolean", "bool", "bool", "Bool"],
  _Bool: ["boolean", "Boolean", "bool"],
  int1_t: ["boolean", "Boolean", "bool", "bool", "Bool"],
  char: ["char", "Char", "char", "int", "CChar"],
  byte: ["byte", "Byte", "byte"],
  int8_t: ["byte", "Byte", "sbyte", "int", "Int8"],
  uint8_t: ["byte", "Byte", "byte", "int", "UInt8"],
  short: ["short", "Short", "short"],
  int16_t: ["short", "Short", "short", "int", "Int16"],
  uint16_t: ["short", "Short", "ushort", "int", "UInt16"],
  ushort: [undefined, undefined, "ushort"],
  int: ["int", "Int", "int", "int", "Int32"],
  uint: [undefined, undefined, "uint"],
  int32_t: ["int", "Int", "int", "int", "Int32"],
  uint32_t: ["int", "Int", "uint", "int", "UInt32"],
  long: ["long", "Long", "long", "int", "Int"],
  ulong: [undefined, undefined, "ulong"],
  int64_t: ["long", "Long", "long", "int", "Int64"],
  uint64_t: ["long", "Long", "ulong", "int", "UInt64"],
  intptr_t: ["long", "Long", "nint", "int"],
  uintptr_t: ["long", "Long", "nuint", "int"],
  nint: [undefined, undefined, "nint"],
  nuint: [undefined, undefined, "nuint"],
  size_t: ["long", "Long", "nuint", "int", "UInt"],
  ssize_t: ["long", "Long", "nint", "int"],
  float: ["float", "Float", "float", "double", "Float"],
  double: ["double", "Double", "double", "double", "Double"],
  decimal: [undefined, undefined, "decimal"],
  string: [undefined, undefined, "string"],
  object: [undefined, undefined, "object"],
  dynamic: [undefined, undefined, "dynamic"],
  boolean: [undefined, "Boolean"],
  CFAllocatorRef: [undefined, undefined, undefined, undefined, "CFAllocator"],
  CFArrayRef: [undefined, undefined, undefined, undefined, "CFArray"],
  CFDictionaryRef: [undefined, undefined, undefined, undefined, "CFDictionary"],
  CFMutableStringRef: [
    undefined,
    undefined,
    undefined,
    undefined,
    "CFMutableString",
  ],
  CFStringRef: [undefined, undefined, undefined, undefined, "CFString"],
};

export function cSourceType(
  name: string,
  dialect: CSourceDialect,
): string | undefined {
  return TYPES[name]?.[DIALECTS.indexOf(dialect)];
}
