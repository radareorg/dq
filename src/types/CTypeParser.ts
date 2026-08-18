import { TypeInfo } from "../ir/IR.ts";

// Named-type sizes resolved from the r2 type DB (`tj` base types plus struct/
// enum sizes from `tsj`/`tej`). Seeded once per session by the IR builder.
// Names that are neither well-known C scalars nor present here stay opaque
// (size 0 = unknown) instead of being guessed as a 32-bit scalar.
let namedTypeSizes: ReadonlyMap<string, number> | undefined;

export function setNamedTypeSizes(
  sizes: ReadonlyMap<string, number> | undefined,
): void {
  namedTypeSizes = sizes;
}

export function typeInfoFromCType(typeText: unknown): TypeInfo | undefined {
  if (typeof typeText !== "string") return undefined;

  const normalized = typeText.trim().replace(/\s+/g, " ");
  if (!normalized) return undefined;

  const pointerDepth = (normalized.match(/\*/g) || []).length;
  const baseText = normalized.replace(/\*/g, "").trim();
  let type = scalarTypeInfo(baseText);
  for (let i = 0; i < pointerDepth; i++) type = pointerType(type);
  return type;
}

function pointerType(to: TypeInfo): TypeInfo {
  // Spell pointers the way r2 does ("char *", "char **").
  const name = to.isPointer ? to.name + "*" : to.name + " *";
  return new TypeInfo(name, 64, true, false, undefined, to);
}

/** Bit size for well-known C scalar spellings; undefined when not a scalar. */
function wellKnownScalarSize(text: string): number | undefined {
  switch (text) {
    case "void":
      return 0;
    case "bool":
    case "_Bool":
    case "char":
    case "signed char":
    case "unsigned char":
    case "int8_t":
    case "uint8_t":
      return 8;
    case "short":
    case "short int":
    case "unsigned short":
    case "unsigned short int":
    case "int16_t":
    case "uint16_t":
      return 16;
    case "int":
    case "signed int":
    case "unsigned int":
    case "int32_t":
    case "uint32_t":
    case "float":
      return 32;
    case "long":
    case "long int":
    case "long long":
    case "long long int":
    case "unsigned long":
    case "unsigned long int":
    case "unsigned long long":
    case "unsigned long long int":
    case "int64_t":
    case "uint64_t":
    case "ssize_t":
    case "size_t":
    case "ptrdiff_t":
    case "uintptr_t":
    case "uintmax_t":
    case "double":
    case "floating_point":
      return 64;
    case "long double":
      return 128;
    default:
      return undefined;
  }
}

function scalarTypeInfo(typeText: string): TypeInfo {
  const text = typeText.replace(/\bconst\b/g, "").trim();
  if (!text) return new TypeInfo("void", 0);

  const size = wellKnownScalarSize(text) ?? namedTypeSizes?.get(text);
  // Unknown name: keep it as a named opaque type with unknown size rather
  // than silently inventing an int32.
  return new TypeInfo(text, size ?? 0);
}
