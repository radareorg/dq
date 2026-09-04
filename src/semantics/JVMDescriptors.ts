// Syntax-only JVM descriptor parsing shared by Java, Kotlin, Dalvik, and JNI.

const PRIMITIVE_TAGS = new Set(["Z", "B", "C", "S", "I", "J", "F", "D"]);

export interface JVMTypeDescriptor {
  descriptor: string;
  tag: string;
  dimensions: number;
  internalName?: string;
  parameterUnits: number;
}

export interface JVMMethodDescriptor {
  parameters: JVMTypeDescriptor[];
  result: JVMTypeDescriptor;
}

export interface JVMDescriptorOptions {
  allowVoid?: boolean;
  allowUnknownTags?: boolean;
  maxArrayDimensions?: number;
  validateInternalNames?: boolean;
}

interface ParsedJVMType {
  type: JVMTypeDescriptor;
  next: number;
}

function validInternalName(name: string): boolean {
  return name.length > 0 && !/[.;[\]()\s]/u.test(name) &&
    !name.startsWith("/") && !name.endsWith("/") && !name.includes("//");
}

export function parseJVMTypeAt(
  text: string,
  start: number,
  options: JVMDescriptorOptions = {},
): ParsedJVMType | undefined {
  let cursor = start;
  while (text[cursor] === "[") cursor++;
  const dimensions = cursor - start;
  if (dimensions > (options.maxArrayDimensions ?? Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }

  const tag = text[cursor];
  let next = cursor + 1;
  let internalName: string | undefined;
  if (tag === "L") {
    const end = text.indexOf(";", next);
    if (end < 0) return undefined;
    internalName = text.slice(next, end);
    if (options.validateInternalNames && !validInternalName(internalName)) {
      return undefined;
    }
    next = end + 1;
  } else if (
    !PRIMITIVE_TAGS.has(tag) &&
    !(tag === "V" && options.allowVoid) && !options.allowUnknownTags
  ) {
    return undefined;
  }

  return {
    type: {
      descriptor: text.slice(start, next),
      tag,
      dimensions,
      internalName,
      parameterUnits: dimensions > 0 ? 1 : tag === "J" || tag === "D" ? 2 : 1,
    },
    next,
  };
}

export function parseJVMType(
  descriptor: string,
  options: JVMDescriptorOptions = {},
): JVMTypeDescriptor | undefined {
  const parsed = parseJVMTypeAt(descriptor, 0, options);
  return parsed?.next === descriptor.length ? parsed.type : undefined;
}

export function parseJVMDescriptorList(
  text: string,
  options: JVMDescriptorOptions = {},
): JVMTypeDescriptor[] | undefined {
  const result: JVMTypeDescriptor[] = [];
  for (let cursor = 0; cursor < text.length;) {
    const parsed = parseJVMTypeAt(text, cursor, options);
    if (!parsed) return undefined;
    result.push(parsed.type);
    cursor = parsed.next;
  }
  return result;
}

export function parseJVMMethod(
  descriptor: string,
  options: JVMDescriptorOptions = {},
): JVMMethodDescriptor | undefined {
  if (descriptor[0] !== "(") return undefined;
  const close = descriptor.indexOf(")", 1);
  if (close < 0) return undefined;
  const parameters = parseJVMDescriptorList(
    descriptor.slice(1, close),
    options,
  );
  const result = parseJVMType(descriptor.slice(close + 1), {
    ...options,
    allowVoid: true,
  });
  return parameters && result && !(result.tag === "V" && result.dimensions)
    ? { parameters, result }
    : undefined;
}
