import { type FunctionNode, ReturnNode } from "../ast/HighLevelAST.ts";
import { variableWrite, walkAst } from "../ast/AstTraversal.ts";
import { nullish, ValueKind, valueKinds } from "../analysis/ValueKinds.ts";
import type { TypeInfo } from "../ir/IR.ts";

// Match the values emitted by the JS renderer. In particular it uses number
// literals and operators even for 64-bit integers.
export function typescriptType(type: TypeInfo): string {
  const name = type.name.toLowerCase().replace(
    /\b(const|volatile|restrict)\b/g,
    "",
  ).trim().replace(/\s+/g, " ");
  if (type.isArray && type.underlyingType) {
    return typescriptType(type.underlyingType) + "[]";
  }
  if (/^char(\s*\*)+$/.test(name)) {
    return "string" + "[]".repeat(name.split("*").length - 2);
  }
  if (type.isPointer || name.endsWith("*")) {
    if (!type.underlyingType || type.underlyingType.name === "void") {
      return "unknown";
    }
    return typescriptType(type.underlyingType) + "[]";
  }
  if (/^(bool|boolean|_bool|int1_t)$/.test(name)) return "boolean";
  if (/^(string|std::string|java\.lang\.string|system\.string)$/.test(name)) {
    return "string";
  }
  if (/^(dynamic|any)$/.test(name)) return "any";
  if (/^(void|undefined|null|object|bigint|symbol|never)$/.test(name)) {
    return name;
  }
  if (
    /^(number|float|double|long double|u?intptr_t|ptrdiff_t|ss?ize_t)$/.test(
      name,
    )
  ) return "number";
  if (/^(u?int(8|16|32|64|128)?(_t)?|[iu](8|16|32|64))$/.test(name)) {
    return "number";
  }
  if (
    /^((un)?signed )?(char|short|long|long long|int)( int)?$/.test(name) ||
    name === "signed" || name === "unsigned"
  ) return "number";
  return "unknown";
}

// Keep the declared type for ordinary values. A dynamic binding can be
// narrowed only if every incoming value has a known representation.
function unionType(kinds: number, declared: string): string {
  if (kinds & ValueKind.Missing) return "unknown";
  if (!kinds || (!(kinds & nullish) && declared !== "any")) return declared;
  if (kinds === ValueKind.Unknown) return declared;
  const types = new Set<string>();
  if (kinds & ValueKind.Unknown) {
    if (["any", "unknown", "null", "undefined", "void"].includes(declared)) {
      return "unknown";
    }
    types.add(declared);
  }
  if (kinds & (ValueKind.Zero | ValueKind.Nonzero)) types.add("number");
  if (kinds & ValueKind.String) types.add("string");
  if (kinds & ValueKind.Boolean) types.add("boolean");
  if (kinds & ValueKind.Null) types.add("null");
  if (kinds & ValueKind.Undefined) types.add("undefined");
  return [...types].join(" | ");
}

export function typescriptBindings(fn: FunctionNode): Map<string, string> {
  const writes = new Map<string, number>();
  walkAst(fn.body, (node) => {
    const write = variableWrite(node);
    if (!write?.value) return;
    writes.set(
      write.name,
      (writes.get(write.name) ?? 0) | valueKinds(write.value),
    );
  });
  const result = new Map<string, string>();
  for (const [name, kinds] of writes) {
    if (kinds & (nullish | ValueKind.Missing)) {
      result.set(name, unionType(kinds, "unknown"));
    }
  }
  return result;
}

export function typescriptResult(fn: FunctionNode): string {
  const { returnType, returnTypes } = fn.signature;
  const result = returnTypes && returnTypes.length > 1
    ? "[" + returnTypes.map(typescriptType).join(", ") + "]"
    : typescriptType(returnType);
  let kinds = 0;
  walkAst(fn.body, (node) => {
    if (!(node instanceof ReturnNode) || node.flowUnreachable) return;
    if (node.expr) kinds |= valueKinds(node.expr);
    else if (result !== "void") kinds |= ValueKind.Undefined;
  });
  return unionType(kinds, result);
}

export function wrappedResult(
  result: string,
  async: boolean,
  generator: boolean,
): string {
  if (generator) {
    return `${
      async ? "AsyncGenerator" : "Generator"
    }<unknown, ${result}, unknown>`;
  }
  return async ? `Promise<${result}>` : result;
}
