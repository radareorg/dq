import { IRVariableFact, TypeInfo } from "../ir/IR.js";
import { stackSlotFactFromRef } from "../structurer/StackSlot.js";

export function buildLocalVarFacts(vars: any[]): IRVariableFact[] {
  return vars
    .map((v) => localVarFactFromR2(v))
    .filter((fact): fact is IRVariableFact => fact !== undefined);
}

export function localVarFactFromR2(v: any): IRVariableFact | undefined {
  if (!v || typeof v.name !== "string" || v.name.length === 0) {
    return undefined;
  }

  const kind = variableKind(v);
  const type = typeInfoFromR2(v.type);
  const storage = storageFromR2Ref(v.ref, kind, v.name, type);

  return {
    name: v.name,
    kind,
    type,
    storage,
    source: "afvj",
    confidence: storage.kind === "unknown" ? "low" : "high",
  };
}

export function typeInfoFromR2(typeText: unknown): TypeInfo | undefined {
  if (typeof typeText !== "string" || typeText.trim().length === 0) {
    return undefined;
  }

  const text = typeText.trim().replace(/\s+/g, " ");
  const pointerDepth = (text.match(/\*/g) || []).length;
  const baseText = text.replace(/\*/g, "").trim();
  let type = scalarTypeInfo(baseText);
  for (let i = 0; i < pointerDepth; i++) type = TypeInfo.pointer(type);
  return type;
}

function variableKind(v: any): "arg" | "local" {
  if (v.kind === "arg" || v.kind === "reg") return "arg";
  return "local";
}

function storageFromR2Ref(
  ref: any,
  kind: "arg" | "local",
  name: string,
  type: TypeInfo | undefined,
): IRVariableFact["storage"] {
  if (typeof ref === "string" && ref.length > 0) {
    return { kind: "register", register: ref };
  }

  const stackRef = typeof ref === "object" && ref
    ? { ...ref, type }
    : undefined;
  const fact = stackSlotFactFromRef(
    stackRef,
    kind === "arg" ? "r2-arg" : "r2-local",
    name,
  );
  if (!fact) return { kind: "unknown" };

  return {
    kind: "stack",
    base: fact.id.base,
    baseRole: fact.id.baseRole,
    offset: fact.id.offset,
    width: fact.id.width,
  };
}

function scalarTypeInfo(text: string): TypeInfo {
  switch (text) {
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
      return TypeInfo.integer(64);
    case "unsigned long":
    case "unsigned long int":
    case "unsigned long long":
    case "unsigned long long int":
    case "uint64_t":
      return TypeInfo.integer(64, false);
    default:
      return new TypeInfo(text, 32);
  }
}
