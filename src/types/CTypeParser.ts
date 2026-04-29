import { TypeInfo } from "../ir/IR.ts";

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
  return new TypeInfo(to.name + "*", 64, true, false, undefined, to);
}

function scalarTypeInfo(typeText: string): TypeInfo {
  const text = typeText.replace(/\bconst\b/g, "").trim();

  switch (text) {
    case "void":
      return new TypeInfo("void", 0);
    case "bool":
    case "_Bool":
      return new TypeInfo("bool", 8);
    case "char":
    case "signed char":
    case "int8_t":
      return TypeInfo.integer(8);
    case "unsigned char":
    case "uint8_t":
      return TypeInfo.integer(8, false);
    case "short":
    case "short int":
    case "int16_t":
      return TypeInfo.integer(16);
    case "unsigned short":
    case "unsigned short int":
    case "uint16_t":
      return TypeInfo.integer(16, false);
    case "int":
    case "signed int":
    case "int32_t":
      return TypeInfo.integer(32);
    case "unsigned int":
    case "uint32_t":
      return TypeInfo.integer(32, false);
    case "long":
    case "long int":
    case "long long":
    case "long long int":
    case "int64_t":
    case "ssize_t":
    case "ptrdiff_t":
      return TypeInfo.integer(64);
    case "unsigned long":
    case "unsigned long int":
    case "unsigned long long":
    case "unsigned long long int":
    case "uint64_t":
    case "size_t":
    case "uintptr_t":
    case "uintmax_t":
      return TypeInfo.integer(64, false);
    case "float":
      return new TypeInfo("float", 32);
    case "double":
    case "floating_point":
      return new TypeInfo("double", 64);
    case "long double":
      return new TypeInfo("long double", 128);
    default:
      return new TypeInfo(text || "int32_t", 32);
  }
}
