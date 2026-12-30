import { kindNames } from "../analysis/ValueKinds.ts";
import { CHILD_KEYS } from "../ast/AstTraversal.ts";
import {
  AstKind,
  AstNode,
  LoopType,
  nullishKind,
} from "../ast/HighLevelAST.ts";

export type ASTValue =
  | string
  | number
  | boolean
  | null
  | ASTValue[]
  | ASTRecord;
export interface ASTRecord {
  [key: string]: ASTValue;
}

/** Traversal owns children. Only these additional properties are public. */
const ATTRIBUTES: Partial<Record<AstKind, readonly string[]>> = {
  [AstKind.Function]: [
    "name",
    "signature",
    "attributes",
    "diagnostics",
    "factNotes",
    "summary",
    "callingConvention",
    "receiver",
    "isAsync",
    "isGenerator",
  ],
  [AstKind.VariableDecl]: ["name", "typeDesc", "weakType"],
  [AstKind.Label]: ["name"],
  [AstKind.Goto]: ["target", "label"],
  [AstKind.Loop]: ["loopType"],
  [AstKind.Switch]: ["exhaustive", "observedTargets"],
  [AstKind.SwitchCase]: ["label"],
  [AstKind.Try]: ["catchVariable", "handlerAddr", "sharedPad"],
  [AstKind.Nullish]: ["literalKind"],
  [AstKind.Const]: ["value", "literalKind"],
  [AstKind.VarRef]: ["name"],
  [AstKind.MemberAccess]: ["member", "arrow"],
  [AstKind.Unary]: ["op"],
  [AstKind.Binary]: ["op"],
  [AstKind.Call]: [
    "func",
    "functionSummary",
    "doesNotReturn",
    "targetAddr",
    "returnStorage",
    "callKind",
    "branchTargets",
    "observedTargets",
    "allocationType",
    "constructorCall",
    "cPlusPlusVirtualCall",
  ],
  [AstKind.Cast]: ["toType"],
  [AstKind.EnumConst]: ["name", "enumName"],
  [AstKind.Composite]: ["rawWords"],
  [AstKind.AbiProjection]: ["word", "sourceType", "representation"],
};

const TYPE_FIELDS = [
  "name",
  "size",
  "signed",
  "isPointer",
  "isArray",
  "arraySize",
  "underlyingType",
  "returnType",
  "returnTypes",
  "parameters",
  "returnTypeSource",
  "jvmStatic",
  "returnRegisterWriteWidth",
  "conflictingPointerTypes",
] as const;
const TYPE_REFS = new Set([
  "underlyingType",
  "returnType",
  "type",
]);

function tag(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}

/** Build one versioned, language-neutral document for either renderer. */
export function structuredAST(root: AstNode): ASTRecord {
  return new ASTEncoder().document(root);
}

class ASTEncoder {
  private typeIds = new Map<object, string>();
  private types: ASTRecord[] = [];

  document(root: AstNode): ASTRecord {
    const encoded = this.node(root);
    return {
      kind: "reflow-ast",
      schemaVersion: 1,
      root: encoded,
      types: this.types,
    };
  }

  private typeRef(input: unknown): ASTValue {
    if (input === undefined || input === null) return null;
    if (typeof input === "string") return { name: input };
    if (typeof input !== "object") throw new Error("Invalid AST type metadata");
    const type = input as Record<string, unknown>;
    const existing = this.typeIds.get(type);
    if (existing) return { ref: existing };
    const id = `t${this.types.length}`;
    this.typeIds.set(type, id);
    const out: ASTRecord = {
      id,
      kind: Array.isArray(type.parameters) ? "function" : "type-info",
    };
    // Register before walking members: struct/pointer graphs can be recursive.
    this.types.push(out);
    for (const field of TYPE_FIELDS) {
      const value = type[field];
      if (value === undefined) continue;
      out[field] = field === "returnTypes" && Array.isArray(value)
        ? value.map((t) => this.typeRef(t))
        : TYPE_REFS.has(field)
        ? this.typeRef(value)
        : this.value(value, true);
    }
    return { ref: id };
  }

  private node(node: AstNode): ASTRecord {
    if (!AstKind[node.kind]) {
      throw new Error(`Unsupported AST kind: ${node.kind}`);
    }
    const source = node as AstNode & Record<string, unknown>;
    const out: ASTRecord = {
      kind: nullishKind(node) ? "nullish" : tag(AstKind[node.kind]),
      addrRange: node.addrRange.map((addr) => this.address(addr)),
    };
    const type = node.typeInfo ??
      (node.kind === AstKind.Function ? source.signature : undefined);
    if (type !== undefined) out.typeInfo = this.typeRef(type);
    if (node.kind === AstKind.VarRef && typeof source.flowKinds === "number") {
      out.valueKinds = kindNames(source.flowKinds);
    }
    for (
      const field of [
        "annotation",
        "synthetic",
        "confidence",
        "provenance",
        ...ATTRIBUTES[node.kind] ?? [],
        ...CHILD_KEYS[node.kind] ?? [],
      ]
    ) {
      // Schema v1 exposes the declaration type under both names.
      if (field === "value" && nullishKind(node)) continue;
      const value = field === "typeDesc" ? node.typeInfo : source[field];
      if (value === undefined) continue;
      if (["signature", "typeDesc", "toType"].includes(field)) {
        out[field] = this.typeRef(value);
      } else if (
        field === "targetAddr" || field === "handlerAddr" ||
        (field === "target" && node.kind === AstKind.Goto)
      ) {
        out[field] = this.address(value);
      } else if (field === "loopType") {
        const name = typeof value === "number" && LoopType[value];
        if (!name) throw new Error(`Unsupported loop type: ${value}`);
        out[field] = tag(name);
      } else if (field === "value" && node.kind === AstKind.Const) {
        out.valueKind = typeof value === "string"
          ? "string"
          : typeof value === "bigint" ||
              Number.isInteger(value) && !Object.is(value, -0)
          ? "integer"
          : "float";
        out.value = Object.is(value, -0) ? "-0" : String(value);
      } else {
        out[field] = this.value(value);
      }
    }
    return out;
  }

  private address(value: unknown): string {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid AST address: ${value}`);
    }
    return `0x${value.toString(16)}`;
  }

  private value(value: unknown, typeMetadata = false): ASTValue {
    if (value === null) return null;
    if (value instanceof AstNode) return this.node(value);
    if (Array.isArray(value)) {
      return value.map((item) => this.value(item, typeMetadata));
    }
    if (typeof value === "object") {
      const out: ASTRecord = {};
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || typeof item === "function") continue;
        out[key] = typeMetadata && TYPE_REFS.has(key)
          ? this.typeRef(item)
          : this.value(item, typeMetadata);
      }
      return out;
    }
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") {
      return Number.isFinite(value) && !Object.is(value, -0) &&
          (!Number.isInteger(value) || Number.isSafeInteger(value))
        ? value
        : Object.is(value, -0)
        ? "-0"
        : String(value);
    }
    if (typeof value === "string" || typeof value === "boolean") return value;
    throw new Error(`Unsupported AST value: ${typeof value}`);
  }
}
