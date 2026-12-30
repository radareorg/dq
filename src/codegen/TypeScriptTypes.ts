import {
  CallExpr,
  type FunctionNode,
  ReturnNode,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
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

export function typescriptResult(
  fn: FunctionNode,
  async: boolean,
  generator: boolean,
): string {
  const { returnType, returnTypes } = fn.signature;
  let result = returnTypes && returnTypes.length > 1
    ? "[" + returnTypes.map(typescriptType).join(", ") + "]"
    : typescriptType(returnType);
  // A missing machine result is rendered as undefined, even when the ABI
  // suggests a concrete result type.
  if (
    !["void", "undefined", "any", "unknown"].includes(result) &&
    someAst(fn.body, (node) =>
      node instanceof ReturnNode && (!node.expr ||
        (node.synthetic === true && node.expr instanceof CallExpr &&
          node.expr.callKind === "unknown-value")))
  ) result += " | undefined";

  if (generator) {
    return `${
      async ? "AsyncGenerator" : "Generator"
    }<unknown, ${result}, unknown>`;
  }
  return async ? `Promise<${result}>` : result;
}
