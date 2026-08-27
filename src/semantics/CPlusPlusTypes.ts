// C++ names and runtime class facts recovered from r2's demangler/RTTI data.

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
  vtableOffset?: number;
  /** Address of the exact vtable containing this slot (newer r2). */
  vtableAddr?: number;
  /** Offset of that vptr within the complete object. */
  vtableBaseOffset?: number;
}

export interface CPlusPlusClassFact {
  name: string;
  lang?: string;
  fields: Array<{ name: string; type?: string; offset?: number }>;
  methods: CPlusPlusFunctionFact[];
  bases: CPlusPlusBaseFact[];
  vtables: CPlusPlusVTableFact[];
}

export interface ParsedCPlusPlusSignature {
  signature: string;
  name: string;
  qualifiedName: string;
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
  const result: string[] = [];
  let start = 0;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let index = 0; index < text.length; index++) {
    switch (text[index]) {
      case "<":
        angle++;
        break;
      case ">":
        angle = Math.max(0, angle - 1);
        break;
      case "(":
        paren++;
        break;
      case ")":
        paren = Math.max(0, paren - 1);
        break;
      case "[":
        bracket++;
        break;
      case "]":
        bracket = Math.max(0, bracket - 1);
        break;
      case ",":
        if (angle === 0 && paren === 0 && bracket === 0) {
          result.push(text.slice(start, index).trim());
          start = index + 1;
        }
        break;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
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
  const cleanedPrefix = prefix.replace(/\[abi:[^\]]+\]/g, "");
  const qualifiedName = owner && !cleanedPrefix.includes("::")
    ? `${owner}::${cleanedPrefix}`
    : cleanedPrefix;
  const separator = qualifiedName.lastIndexOf("::");
  const name = qualifiedName.slice(separator + 2);
  const simpleOwner = owner?.slice(owner.lastIndexOf("::") + 2);
  return {
    signature,
    name,
    qualifiedName,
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
  if (/^[A-Za-z_~][A-Za-z0-9_:<>~, *&\[\]]*$/.test(stripped)) {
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
