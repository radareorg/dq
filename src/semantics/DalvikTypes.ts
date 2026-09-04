import { ExprNode } from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { javaSourceType } from "./JavaTypes.ts";
import { parseJVMMethod } from "./JVMDescriptors.ts";
import { type DalvikFieldRef, type DalvikOp } from "./DalvikParser.ts";

const PRIMITIVE_DESCRIPTORS: Readonly<Record<string, string>> = {
  int: "I",
  long: "J",
  float: "F",
  double: "D",
  byte: "B",
  char: "C",
  short: "S",
  boolean: "Z",
};
const ELEMENT_DESCRIPTORS: Readonly<Record<string, string>> = {
  wide: "J",
  object: "Ljava/lang/Object;",
  boolean: "Z",
  byte: "B",
  char: "C",
  short: "S",
};

/** TypeInfo for a JVM descriptor (`I`, `J`, `Ljava/lang/String;`, `[I`). */
export function dalvikTypeInfo(descriptor: string): TypeInfo {
  const array = descriptor.startsWith("[");
  const base = descriptor.replace(/^\[+/, "");
  return new TypeInfo(
    javaSourceType(descriptor),
    base === "J" || base === "D" ? 64 : base === "V" ? 0 : 32,
    array || descriptor.startsWith("L"),
    array,
  );
}

export function annotateDalvikType<T extends ExprNode>(
  node: T,
  descriptor: string,
): T {
  node.typeInfo = dalvikTypeInfo(descriptor);
  (node as any).javaType = node.typeInfo.name;
  return node;
}

export function primitiveDescriptor(type: string): string {
  return PRIMITIVE_DESCRIPTORS[type] ?? "I";
}

export function elementDescriptor(element?: string): string | undefined {
  return element ? ELEMENT_DESCRIPTORS[element] : undefined;
}

const FIXED_RESULT_DESCRIPTORS: Partial<Record<DalvikOp["kind"], string>> = {
  "const-string": "Ljava/lang/String;",
  "const-class": "Ljava/lang/Class;",
  "instance-of": "Z",
  "array-length": "I",
  cmp: "I",
};

/** Descriptor of the value produced by an op, where the op fixes it. */
export function dalvikResultDescriptor(op: DalvikOp): string | undefined {
  switch (op.kind) {
    case "new-instance":
    case "new-array":
    case "filled-new-array":
    case "check-cast":
      return op.type;
    case "iget":
    case "iput":
    case "sget":
    case "sput":
      return op.field.descriptor;
    case "convert":
      return primitiveDescriptor(op.to);
    case "binary":
      return op.floating
        ? (op.width === 64 ? "D" : "F")
        : (op.width === 64 ? "J" : "I");
    case "aget":
    case "aput":
      return elementDescriptor(op.element);
    default:
      return FIXED_RESULT_DESCRIPTORS[op.kind];
  }
}

export type DalvikScalarType = "int" | "long" | "float" | "double";

const SCALAR_DESCRIPTOR_TYPES: Readonly<Record<string, DalvikScalarType>> = {
  J: "long",
  D: "double",
  F: "float",
  I: "int",
  S: "int",
  B: "int",
  C: "int",
  Z: "int",
};

function scalarDescriptorType(
  descriptor: string,
): DalvikScalarType | undefined {
  return SCALAR_DESCRIPTOR_TYPES[descriptor];
}

function invokeParameterDescriptor(
  op: Extract<DalvikOp, { kind: "invoke" }>,
  register: string,
): string | undefined {
  const open = op.method.indexOf("(");
  if (open < 0) return undefined;
  const params = parseJVMMethod(
    op.method.slice(open),
    { allowVoid: true, allowUnknownTags: true },
  )?.parameters;
  if (!params) return undefined;
  let slot = op.flavour === "static" ? 0 : 1;
  for (const param of params) {
    if (op.regs[slot] === register) return param.descriptor;
    if (param.parameterUnits === 2 && op.regs[slot + 1] === register) {
      return param.descriptor;
    }
    slot += param.parameterUnits;
  }
  return undefined;
}

/** Infer a constant's scalar type from its first use in one basic block. */
export function inferDalvikConstantType(
  register: string,
  following: DalvikOp[],
  returnDescriptor?: string,
): DalvikScalarType | undefined {
  const aliases = new Set([register]);
  const holds = (name: string): boolean => aliases.has(name);
  for (const op of following) {
    switch (op.kind) {
      case "binary":
        if (
          holds(op.left) || (typeof op.right === "string" && holds(op.right))
        ) {
          if (op.floating) return op.width === 64 ? "double" : "float";
          return op.width === 64 ? "long" : "int";
        }
        break;
      case "unary":
        if (holds(op.src)) return op.width === 64 ? "long" : "int";
        break;
      case "convert":
        if (holds(op.src)) return op.from as DalvikScalarType;
        break;
      case "cmp":
        if (holds(op.left) || holds(op.right)) return op.type;
        break;
      case "move":
        if (holds(op.src)) aliases.add(op.dst);
        else if (holds(op.dst)) aliases.delete(op.dst);
        continue;
      case "invoke":
        for (const name of aliases) {
          const descriptor = invokeParameterDescriptor(op, name);
          const type = descriptor
            ? scalarDescriptorType(descriptor)
            : undefined;
          if (type) return type;
        }
        break;
      case "iput":
      case "sput":
        if (holds(op.value)) return scalarDescriptorType(op.field.descriptor);
        break;
      case "iget":
      case "sget":
      case "aget":
        if (holds(op.value)) return undefined;
        break;
      case "aput":
        if (holds(op.value)) {
          return op.element && op.element !== "wide" ? "int" : undefined;
        }
        break;
      case "return":
        if (op.value && holds(op.value) && returnDescriptor) {
          return scalarDescriptorType(returnDescriptor);
        }
        break;
      case "filled-new-array":
        if (op.regs.some(holds)) return "int";
        break;
      default:
        break;
    }
    if ("dst" in op && holds(op.dst)) return undefined;
  }
  return undefined;
}

export function decodeDalvikDouble(bits: bigint): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(64, bits));
  return view.getFloat64(0);
}

export function decodeDalvikFloat(bits: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits >>> 0);
  return view.getFloat32(0);
}

export function fieldKey(field: DalvikFieldRef): string {
  return `${field.owner}->${field.name}:${field.descriptor}`;
}

export function parseFieldKey(key: string): DalvikFieldRef | undefined {
  const match = key.match(/^(L[^;]+;)->([^:]+):(.+)$/);
  return match
    ? { owner: match[1], name: match[2], descriptor: match[3] }
    : undefined;
}
