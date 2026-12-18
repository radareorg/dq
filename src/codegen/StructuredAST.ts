import { AstKind, AstNode, LoopType } from "../ast/HighLevelAST.ts";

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

/** Public fields only: compiler bookkeeping must not become part of the format. */
const FIELDS: Record<AstKind, readonly string[]> = {
  [AstKind.Program]: ["globals", "functions"],
  [AstKind.Function]: [
    "name",
    "signature",
    "attributes",
    "diagnostics",
    "summary",
    "callingConvention",
    "receiver",
    "isAsync",
    "isGenerator",
    "body",
  ],
  [AstKind.Block]: ["statements"],
  [AstKind.VariableDecl]: ["name", "typeDesc", "initializer", "weakType"],
  [AstKind.Return]: ["expr"],
  [AstKind.Throw]: ["expr"],
  [AstKind.Break]: [],
  [AstKind.Continue]: [],
  [AstKind.Label]: ["name"],
  [AstKind.Goto]: ["target", "label"],
  [AstKind.ExprStmt]: ["expr"],
  [AstKind.Assignment]: ["target", "value"],
  [AstKind.If]: ["condition", "thenBlock", "elseBlock"],
  [AstKind.Loop]: [
    "loopType",
    "init",
    "condition",
    "iter",
    "iterationVariable",
    "iterable",
    "body",
  ],
  [AstKind.Switch]: ["expr", "cases"],
  [AstKind.SwitchCase]: ["label", "body"],
  [AstKind.Try]: [
    "tryBlock",
    "catchVariable",
    "catchBlock",
    "finallyBlock",
    "catchClauses",
    "handlerAddr",
    "sharedPad",
  ],
  [AstKind.Const]: ["value", "literalKind"],
  [AstKind.VarRef]: ["name"],
  [AstKind.MemberAccess]: ["object", "member", "arrow"],
  [AstKind.ArrayAccess]: ["array", "index"],
  [AstKind.Unary]: ["op", "operand"],
  [AstKind.Binary]: ["op", "left", "right"],
  [AstKind.Call]: [
    "func",
    "functionSummary",
    "doesNotReturn",
    "args",
    "callee",
    "receiver",
    "targetAddr",
    "returnStorage",
    "callKind",
    "branchTargets",
    "allocationType",
    "constructorCall",
    "cPlusPlusVirtualCall",
  ],
  [AstKind.Cast]: ["toType", "expr"],
  [AstKind.Deref]: ["expr"],
  [AstKind.Conditional]: ["condition", "whenTrue", "whenFalse"],
  [AstKind.EnumConst]: ["name", "enumName"],
  [AstKind.Tuple]: ["values"],
  [AstKind.Composite]: ["fields", "rawWords"],
  [AstKind.AbiProjection]: ["value", "word", "sourceType", "representation"],
  [AstKind.TupleAssignment]: ["targets", "value"],
};

const TYPE_FIELDS = [
  "name",
  "size",
  "signed",
  "isPointer",
  "isArray",
  "arraySize",
  "length",
  "to",
  "elementType",
  "underlying",
  "underlyingType",
  "returnType",
  "returnTypes",
  "parameters",
  "fields",
  "values",
  "callConv",
  "returnTypeSource",
  "returnRegisterWriteWidth",
  "conflictingPointerTypes",
] as const;
const TYPE_REFS = new Set([
  "to",
  "elementType",
  "underlying",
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

  private typeRef(type: any): ASTValue {
    if (type === undefined || type === null) return null;
    if (typeof type === "string") return { name: type };
    if (typeof type !== "object") throw new Error("Invalid AST type metadata");
    const existing = this.typeIds.get(type);
    if (existing) return { ref: existing };
    const id = `t${this.types.length}`;
    this.typeIds.set(type, id);
    const out: ASTRecord = {
      id,
      kind: typeof type.kind === "string" ? tag(type.kind) : "type-info",
    };
    // Register before walking members: struct/pointer graphs can be recursive.
    this.types.push(out);
    for (const field of TYPE_FIELDS) {
      if (type[field] === undefined) continue;
      out[field] = field === "returnTypes"
        ? type[field].map((t: any) => this.typeRef(t))
        : TYPE_REFS.has(field)
        ? this.typeRef(type[field])
        : this.value(type[field], true);
    }
    return { ref: id };
  }

  private node(node: AstNode): ASTRecord {
    const fields = FIELDS[node.kind];
    if (!fields) throw new Error(`Unsupported AST kind: ${node.kind}`);
    const source = node as any;
    const out: ASTRecord = {
      kind: tag(AstKind[node.kind]),
      addrRange: node.addrRange.map((addr) => this.address(addr)),
    };
    if (node.typeInfo !== undefined) out.typeInfo = this.typeRef(node.typeInfo);
    for (
      const field of [
        "annotation",
        "synthetic",
        "confidence",
        "provenance",
        ...fields,
      ]
    ) {
      const value = source[field];
      if (value === undefined) continue;
      if (["signature", "typeDesc", "toType"].includes(field)) {
        out[field] = this.typeRef(value);
      } else if (
        field === "targetAddr" || field === "handlerAddr" ||
        (field === "target" && node.kind === AstKind.Goto)
      ) {
        out[field] = this.address(value);
      } else if (field === "loopType") {
        const name = LoopType[value];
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

  private address(value: number): string {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid AST address: ${value}`);
    }
    return `0x${value.toString(16)}`;
  }

  private value(value: any, typeMetadata = false): ASTValue {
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
