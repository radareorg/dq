// Java/Dalvik source-level type and method-descriptor helpers.
//
// DEX metadata uses JVM descriptors (`I`, `Ljava/lang/String;`, `[I`) while
// the rest of Reflow carries C-flavoured machine types.  The Java backend
// accepts both and lowers them to legal Java source spellings.

const JAVA_PRIMITIVES: Readonly<Record<string, string>> = {
  V: "void",
  Z: "boolean",
  B: "byte",
  C: "char",
  S: "short",
  I: "int",
  J: "long",
  F: "float",
  D: "double",
};

const C_TO_JAVA: Readonly<Record<string, string>> = {
  void: "void",
  bool: "boolean",
  _Bool: "boolean",
  int1_t: "boolean",
  char: "char",
  int8_t: "byte",
  uint8_t: "byte",
  byte: "byte",
  int16_t: "short",
  uint16_t: "short",
  short: "short",
  int: "int",
  int32_t: "int",
  uint32_t: "int",
  long: "long",
  int64_t: "long",
  uint64_t: "long",
  intptr_t: "long",
  uintptr_t: "long",
  size_t: "long",
  ssize_t: "long",
  float: "float",
  double: "double",
};

export interface JavaMethodDescriptor {
  owner: string;
  name: string;
  parameterDescriptors: string[];
  parameterTypes: string[];
  returnDescriptor: string;
  returnType: string;
}

interface ParsedDescriptor {
  descriptor: string;
  next: number;
}

function parseDescriptorAt(
  text: string,
  start: number,
): ParsedDescriptor | undefined {
  let index = start;
  while (text[index] === "[") index++;
  const head = text[index];
  if (!head) return undefined;
  if (head === "L") {
    const end = text.indexOf(";", index);
    if (end < 0) return undefined;
    return { descriptor: text.slice(start, end + 1), next: end + 1 };
  }
  if (Object.prototype.hasOwnProperty.call(JAVA_PRIMITIVES, head)) {
    return { descriptor: text.slice(start, index + 1), next: index + 1 };
  }
  return undefined;
}

/** Parse a concatenated JVM descriptor list, rejecting partial input. */
export function parseJavaDescriptorList(text: string): string[] | undefined {
  const descriptors: string[] = [];
  let index = 0;
  while (index < text.length) {
    const parsed = parseDescriptorAt(text, index);
    if (!parsed) return undefined;
    descriptors.push(parsed.descriptor);
    index = parsed.next;
  }
  return descriptors;
}

/** Parse `Lpkg/Type.method.name(Args)Ret` as emitted by DEX metadata. */
export function parseJavaMethodDescriptor(
  raw: string | undefined,
): JavaMethodDescriptor | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  text = text.replace(/^(?:sym\.)?(?:imp\.)?/, "");
  const marker = text.lastIndexOf(".method.");
  if (marker < 1) return undefined;
  const open = text.indexOf("(", marker + 8);
  const close = open >= 0 ? text.indexOf(")", open + 1) : -1;
  if (open < 0 || close < 0) return undefined;

  const ownerDescriptor = text.slice(0, marker);
  const name = text.slice(marker + 8, open);
  const parameterDescriptors = parseJavaDescriptorList(
    text.slice(open + 1, close),
  );
  const returnDescriptors = parseJavaDescriptorList(text.slice(close + 1));
  if (
    !name || !parameterDescriptors || !returnDescriptors ||
    returnDescriptors.length !== 1
  ) return undefined;

  const returnDescriptor = returnDescriptors[0];
  return {
    owner: javaSourceType(
      ownerDescriptor.endsWith(";") ? ownerDescriptor : `${ownerDescriptor};`,
    ),
    name,
    parameterDescriptors,
    parameterTypes: parameterDescriptors.map(javaSourceType),
    returnDescriptor,
    returnType: javaSourceType(returnDescriptor),
  };
}

/** Lower a JVM descriptor or recovered C type to a legal Java type. */
export function javaSourceType(name?: string): string {
  if (!name) return "Object";
  let text = name.trim();
  if (!text) return "Object";

  let dimensions = 0;
  while (text.startsWith("[")) {
    dimensions++;
    text = text.slice(1);
  }
  if (dimensions > 0) {
    return javaSourceType(text) + "[]".repeat(dimensions);
  }

  if (text.length === 1 && JAVA_PRIMITIVES[text]) {
    return JAVA_PRIMITIVES[text];
  }
  if (text.startsWith("L") && text.endsWith(";")) {
    const className = text.slice(1, -1).replace(/\//g, ".");
    return javaQualifiedName(className);
  }

  const cArray = text.match(/^(.*)\[[^\]]*\]$/);
  if (cArray) return `${javaSourceType(cArray[1])}[]`;

  const pointerDepth = (text.match(/\*/g) || []).length;
  text = text
    .replace(/\*/g, "")
    .replace(/\b(?:const|volatile|restrict|struct|enum|signed|unsigned)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (pointerDepth > 0) {
    if (text === "char" && pointerDepth === 1) return "String";
    return "Object";
  }

  if (C_TO_JAVA[text]) return C_TO_JAVA[text];
  if (/^[A-Za-z_$][A-Za-z0-9_$.]*(?:\[\])*$/u.test(text)) return text;
  return "Object";
}

const JAVA_KEYWORDS = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "void",
  "volatile",
  "while",
  "true",
  "false",
  "null",
  "_",
]);

/** Sanitize one source identifier and avoid Java's reserved words. */
export function javaIdentifier(raw: string | undefined): string {
  let result = String(raw || "unnamed").replace(/[^A-Za-z0-9_$]/g, "_");
  if (!/^[A-Za-z_$]/.test(result)) result = `_${result}`;
  if (JAVA_KEYWORDS.has(result)) result += "_";
  return result || "unnamed";
}

/** Sanitize each component of a dotted Java class/member name. */
export function javaQualifiedName(raw: string): string {
  return raw
    .replace(/\//g, ".")
    .split(".")
    .filter(Boolean)
    .map(javaIdentifier)
    .join(".") || "Object";
}

export function javaSimpleClassName(qualified: string): string {
  const leaf = qualified.split(".").pop() || qualified;
  return javaIdentifier(leaf);
}
