// CLR/CIL source-level type and canonical method-signature helpers.
//
// radare2 exposes managed methods as:
//   Namespace.Type.Method(this;string[]:args,int:value):bool
// The `this;` marker is metadata, not a source parameter. Generic commas and
// array suffixes mean signature splitting must be nesting-aware.

const SYSTEM_ALIASES: Readonly<Record<string, string>> = {
  "System.Void": "void",
  "System.Boolean": "bool",
  "System.Char": "char",
  "System.SByte": "sbyte",
  "System.Byte": "byte",
  "System.Int16": "short",
  "System.UInt16": "ushort",
  "System.Int32": "int",
  "System.UInt32": "uint",
  "System.Int64": "long",
  "System.UInt64": "ulong",
  "System.IntPtr": "nint",
  "System.UIntPtr": "nuint",
  "System.Single": "float",
  "System.Double": "double",
  "System.Decimal": "decimal",
  "System.String": "string",
  "System.Object": "object",
  Void: "void",
  Boolean: "bool",
  Char: "char",
  SByte: "sbyte",
  Byte: "byte",
  Int16: "short",
  UInt16: "ushort",
  Int32: "int",
  UInt32: "uint",
  Int64: "long",
  UInt64: "ulong",
  IntPtr: "nint",
  UIntPtr: "nuint",
  Single: "float",
  Double: "double",
  Decimal: "decimal",
  String: "string",
  Object: "object",
};

const C_TO_CSHARP: Readonly<Record<string, string>> = {
  void: "void",
  bool: "bool",
  sbyte: "sbyte",
  _Bool: "bool",
  int1_t: "bool",
  char: "char",
  int8_t: "sbyte",
  uint8_t: "byte",
  byte: "byte",
  int16_t: "short",
  uint16_t: "ushort",
  short: "short",
  ushort: "ushort",
  int: "int",
  uint: "uint",
  int32_t: "int",
  uint32_t: "uint",
  long: "long",
  ulong: "ulong",
  int64_t: "long",
  uint64_t: "ulong",
  intptr_t: "nint",
  uintptr_t: "nuint",
  nint: "nint",
  nuint: "nuint",
  size_t: "nuint",
  ssize_t: "nint",
  float: "float",
  double: "double",
  decimal: "decimal",
  string: "string",
  object: "object",
  dynamic: "dynamic",
};

export interface CSharpParameter {
  type: string;
  name?: string;
  byRef?: boolean;
}

export interface CSharpMethodSignature {
  raw: string;
  owner: string;
  name: string;
  parameters: CSharpParameter[];
  returnType: string;
  isInstance: boolean;
  isConstructor: boolean;
  isStaticConstructor: boolean;
}

/** Split only at top-level delimiters, preserving generic and array commas. */
export function splitCSharpTopLevel(text: string, delimiter = ","): string[] {
  const result: string[] = [];
  let start = 0;
  let angle = 0;
  let square = 0;
  let round = 0;
  for (let index = 0; index < text.length; index++) {
    switch (text[index]) {
      case "<":
        angle++;
        break;
      case ">":
        angle = Math.max(0, angle - 1);
        break;
      case "[":
        square++;
        break;
      case "]":
        square = Math.max(0, square - 1);
        break;
      case "(":
        round++;
        break;
      case ")":
        round = Math.max(0, round - 1);
        break;
      default:
        if (
          text[index] === delimiter && angle === 0 && square === 0 &&
          round === 0
        ) {
          result.push(text.slice(start, index).trim());
          start = index + 1;
        }
        break;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

function topLevelColon(text: string): number {
  let angle = 0;
  let square = 0;
  for (let index = text.length - 1; index >= 0; index--) {
    switch (text[index]) {
      case ">":
        angle++;
        break;
      case "<":
        angle = Math.max(0, angle - 1);
        break;
      case "]":
        square++;
        break;
      case "[":
        square = Math.max(0, square - 1);
        break;
      case ":":
        if (angle === 0 && square === 0) return index;
        break;
    }
  }
  return -1;
}

/** Parse radare2's canonical CLR method spelling. */
export function parseCSharpMethodSignature(
  raw: string | undefined,
): CSharpMethodSignature | undefined {
  if (!raw) return undefined;
  const text = raw.trim().replace(/^(?:sym\.)?(?:imp\.)?/, "");
  const open = text.indexOf("(");
  const close = text.lastIndexOf("):");
  if (open < 1 || close < open) return undefined;

  const head = text.slice(0, open);
  let owner = "";
  let name = "";
  if (head.endsWith("..ctor")) {
    owner = head.slice(0, -6);
    name = ".ctor";
  } else if (head.endsWith("..cctor")) {
    owner = head.slice(0, -7);
    name = ".cctor";
  } else {
    const separator = head.lastIndexOf(".");
    if (separator < 1 || separator === head.length - 1) return undefined;
    owner = head.slice(0, separator);
    name = head.slice(separator + 1);
  }
  if (!owner || !name) return undefined;

  let parameterText = text.slice(open + 1, close);
  const isInstance = parameterText === "this;" ||
    parameterText.startsWith("this;");
  if (isInstance) parameterText = parameterText.slice(5);
  const parameters = splitCSharpTopLevel(parameterText).map((entry) => {
    const colon = topLevelColon(entry);
    let type = colon >= 0 ? entry.slice(0, colon).trim() : entry.trim();
    const parameterName = colon >= 0 ? entry.slice(colon + 1).trim() : "";
    const byRef = type.endsWith("&");
    if (byRef) type = type.slice(0, -1).trim();
    return {
      type: csharpSourceType(type),
      ...(parameterName ? { name: parameterName } : {}),
      ...(byRef ? { byRef: true } : {}),
    };
  });
  const returnType = csharpSourceType(text.slice(close + 2));
  return {
    raw: text,
    owner: csharpSourceType(owner),
    name,
    parameters,
    returnType,
    isInstance,
    isConstructor: name === ".ctor",
    isStaticConstructor: name === ".cctor",
  };
}

/** Extract the canonical managed signature stored by r2unity in a comment. */
export function csharpMethodSignatureFromComment(
  comment: string | undefined,
): string | undefined {
  if (!comment) return undefined;
  let text = comment.trim();
  if (!text.startsWith("Method:")) return undefined;
  text = text.slice(7).trim().replace(/^\[[^\]]+\]\s*/, "");

  // r2unity prefixes the signature with source attributes. The signature's
  // owner/method head itself has no whitespace, so the token immediately
  // before the opening parenthesis identifies its start without maintaining
  // a second copy of the modifier vocabulary.
  const open = text.indexOf("(");
  if (open < 1) return undefined;
  const head = text.slice(0, open).trim();
  const start = head.lastIndexOf(" ") + 1;
  const candidate = text.slice(start);
  return parseCSharpMethodSignature(candidate)?.raw;
}

/** Lower a CLR or recovered C type to a legal C# source spelling. */
export function csharpSourceType(name?: string): string {
  if (!name) return "object";
  let text = name.trim();
  if (!text) return "object";

  text = text.replace(/^(?:class|valuetype)\s+/, "").trim();
  const byRef = text.endsWith("&");
  if (byRef) text = text.slice(0, -1).trim();

  const array = text.match(/^(.*)(\[(?:,*)\])$/);
  if (array) return `${csharpSourceType(array[1])}${array[2]}`;

  const pointerDepth = (text.match(/\*/g) || []).length;
  text = text
    .replace(/\*/g, "")
    .replace(/\b(?:const|volatile|restrict|struct|enum|signed|unsigned)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (pointerDepth > 0) return "nint";

  if (SYSTEM_ALIASES[text]) return SYSTEM_ALIASES[text];
  if (C_TO_CSHARP[text]) return C_TO_CSHARP[text];

  const genericOpen = text.indexOf("<");
  if (genericOpen >= 0 && text.endsWith(">")) {
    const outer = text.slice(0, genericOpen).replace(/`\d+$/, "");
    const args = splitCSharpTopLevel(text.slice(genericOpen + 1, -1));
    if (
      !outer.includes(".") &&
      args.some((arg) => /^(?:T|M)\d+$/.test(arg))
    ) {
      return "dynamic";
    }
    return `${csharpQualifiedName(outer)}<${
      args.map(csharpSourceType).join(", ")
    }>`;
  }

  text = text.replace(/`\d+/g, "").replace(/\+/g, ".");
  if (/^(?:!{1,2}|T|M)\d+$/.test(text)) return "dynamic";
  if (/^[A-Za-z_][A-Za-z0-9_.]*(?:\[,*\])?$/u.test(text)) {
    return csharpQualifiedName(text);
  }
  return "object";
}

const CSHARP_KEYWORDS = new Set([
  "abstract",
  "as",
  "base",
  "bool",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "checked",
  "class",
  "const",
  "continue",
  "decimal",
  "default",
  "delegate",
  "do",
  "double",
  "else",
  "enum",
  "event",
  "explicit",
  "extern",
  "false",
  "finally",
  "fixed",
  "float",
  "for",
  "foreach",
  "goto",
  "if",
  "implicit",
  "in",
  "int",
  "interface",
  "internal",
  "is",
  "lock",
  "long",
  "namespace",
  "new",
  "null",
  "object",
  "operator",
  "out",
  "override",
  "params",
  "private",
  "protected",
  "public",
  "readonly",
  "ref",
  "return",
  "sbyte",
  "sealed",
  "short",
  "sizeof",
  "stackalloc",
  "static",
  "string",
  "struct",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "uint",
  "ulong",
  "unchecked",
  "unsafe",
  "ushort",
  "using",
  "virtual",
  "void",
  "volatile",
  "while",
]);

/** Sanitize one C# identifier, using verbatim identifiers for keywords. */
export function csharpIdentifier(raw: string | undefined): string {
  let result = String(raw || "unnamed").replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Za-z_]/.test(result)) result = `_${result}`;
  if (CSHARP_KEYWORDS.has(result)) result = `@${result}`;
  return result || "unnamed";
}

/** Sanitize every component of a qualified CLR type/member name. */
export function csharpQualifiedName(raw: string): string {
  return raw
    .replace(/\+/g, ".")
    .split(".")
    .filter(Boolean)
    .map(csharpIdentifier)
    .join(".");
}

export function csharpSimpleTypeName(raw: string): string {
  const type = csharpSourceType(raw);
  const withoutGeneric = type.replace(/<.*$/, "");
  return withoutGeneric.split(".").pop() || "Decompiled";
}
