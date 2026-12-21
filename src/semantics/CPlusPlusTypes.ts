// C++ names and runtime class facts recovered from r2's demangler/RTTI data.

import { splitTopLevel } from "../utils/DelimitedText.ts";

export interface CPlusPlusBaseFact {
  name: string;
  offset: number;
}

export interface CPlusPlusVTableFact {
  addr: number;
  offset: number;
}

export interface CPlusPlusFunctionFact {
  addr: number;
  /** Demangled spelling, including the source parameter list. */
  signature: string;
  /** Unqualified source member/function name. */
  name: string;
  /** Namespace/class-qualified source name without its parameter list. */
  qualifiedName: string;
  returnType?: string;
  owner?: string;
  parameterTypes: string[];
  flags: string[];
  rawName?: string;
  flagName?: string;
  isConstructor: boolean;
  isDestructor: boolean;
  isConst: boolean;
  isStatic: boolean;
  isVirtual: boolean;
  /** Word index from the Swift metadata address point, distinct from C++ byte offsets. */
  swiftSlot?: number;
  /** Word index from the declaring class's runtime immediate-members offset. */
  swiftRelativeSlot?: number;
  /** Class that declared the overridden Swift slot. */
  swiftOverride?: string;
  vtableOffset?: number;
  /** Address of the exact vtable containing this slot (newer r2). */
  vtableAddr?: number;
  /** Offset of that vptr within the complete object. */
  vtableBaseOffset?: number;
}

export function hasSwiftSlot(method: CPlusPlusFunctionFact): boolean {
  return method.swiftSlot !== undefined ||
    method.swiftRelativeSlot !== undefined;
}

export interface CPlusPlusClassFact {
  name: string;
  lang?: string;
  swiftKind?: "struct" | "enum";
  /** Immediate superclass from Swift's type descriptor. */
  swiftSuperclass?: string;
  /** One Swift context descriptor, or null for a merged identity. */
  swiftDescriptor?: number | null;
  /** Merged records do not describe one ordered Swift value layout. */
  swiftLayoutConflict?: boolean;
  /** Contradictory offsets for the same field prevent receiver lifting. */
  fieldLayoutConflict?: boolean;
  fields: Array<{
    name: string;
    type?: string;
    offset?: number;
    /** Address of the reflection field record, distinct from a value offset. */
    swiftRecord?: number;
  }>;
  methods: CPlusPlusFunctionFact[];
  bases: CPlusPlusBaseFact[];
  vtables: CPlusPlusVTableFact[];
}

/** Preserve every owner and slot of a shared implementation. */
export function classMethodsAt(
  facts: readonly CPlusPlusClassFact[],
  addr: number,
) {
  const entries: { cls: CPlusPlusClassFact; method: CPlusPlusFunctionFact }[] =
    [];
  for (const cls of facts) {
    for (const method of cls.methods ?? []) {
      if (method.addr === addr) entries.push({ cls, method });
    }
  }
  return entries;
}

export interface ParsedCPlusPlusSignature {
  signature: string;
  name: string;
  qualifiedName: string;
  returnType?: string;
  owner?: string;
  parameterTypes: string[];
  isConstructor: boolean;
  isDestructor: boolean;
  isConst: boolean;
}

/** Split a C++ comma list without splitting templates/function types. */
export function splitCPlusPlusParameters(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed === "void") return [];
  return splitTopLevel(text);
}

// A demangler may prefix a specialization with its return type. Only
// outer scopes belong to the function, and an operator's spelling may
// itself contain spaces, angle brackets and qualified conversion types.
function splitFunctionName(prefix: string) {
  let start = 0, member = 0, depth = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (!depth && i === member && /^operator\b/.test(prefix.slice(i))) break;
    const c = prefix[i];
    if ("<([{".includes(c)) depth++;
    else if (">)]}".includes(c)) depth = Math.max(0, depth - 1);
    else if (!depth && c === " ") start = member = i + 1;
    else if (!depth && c === ":" && prefix[i + 1] === ":") {
      member = i + 2;
      i++;
    }
  }
  return {
    returnType: prefix.slice(0, start).trim() || undefined,
    qualifiedName: prefix.slice(start),
    name: prefix.slice(member),
    scoped: member > start,
  };
}

/** Parse the parameter/cv portion retained by Itanium/MSVC demanglers. */
export function parseCPlusPlusSignature(
  raw: unknown,
  owner?: string,
): ParsedCPlusPlusSignature | undefined {
  if (typeof raw !== "string") return undefined;
  const signature = raw.trim();
  const close = signature.lastIndexOf(")");
  if (close < 0) return undefined;
  let depth = 0;
  let open = -1;
  for (let index = close; index >= 0; index--) {
    if (signature[index] === ")") depth++;
    else if (signature[index] === "(" && --depth === 0) {
      open = index;
      break;
    }
  }
  if (open < 0) return undefined;

  const prefix = signature.slice(0, open).trim();
  if (!prefix) return undefined;
  const suffix = signature.slice(close + 1).trim();
  const cleaned = prefix.replace(/\[abi:[^\]]+\]/g, "")
    .replace(/^(?:non-virtual|virtual|covariant return) thunk to /, "");
  const parts = splitFunctionName(cleaned);
  const qualifiedName = owner && !parts.scoped
    ? `${owner}::${parts.name}`
    : parts.qualifiedName;
  const name = parts.name;
  const simpleOwner = owner && splitFunctionName(owner).name.split("<")[0];
  return {
    signature,
    name,
    qualifiedName,
    returnType: parts.returnType,
    owner,
    parameterTypes: splitCPlusPlusParameters(
      signature.slice(open + 1, close),
    ),
    isConstructor: !!simpleOwner && name === simpleOwner,
    isDestructor: name.startsWith("~"),
    isConst: /(?:^|\s)const(?:\s|$)/.test(suffix),
  };
}

/** Keep scopes/templates/operators while removing r2 flag decoration. */
export function cPlusPlusQualifiedName(name: string): string {
  const stripped = name
    .replace(/^(?:sym\.imp\.|sym\.|dbg\.|imp\.)/, "")
    .replace(/\[abi:[^\]]+\]/g, "");
  if (/^[A-Za-z_~][A-Za-z0-9_:<>~, *&\[\]]*(?:operator\(\))?$/.test(stripped)) {
    return stripped;
  }
  return stripped
    .split("::")
    .map((part) => cPlusPlusIdentifier(part))
    .join("::");
}

export function cPlusPlusIdentifier(name: string): string {
  if (/^operator(?:\s|\W)/.test(name) || /^~[A-Za-z_]\w*$/.test(name)) {
    return name;
  }
  let result = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Za-z_]/.test(result)) result = `_${result}`;
  return result || "unnamed";
}
