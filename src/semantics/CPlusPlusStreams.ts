// The standard streams have member overloads for numbers and free overloads
// for characters and strings. Both pass the stream in the first ABI slot.
import {
  BinaryExpr,
  ConstExpr,
  type ExprNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import type { CPlusPlusFunctionFact } from "./CPlusPlusTypes.ts";

export function streamTypeName(type: string): string {
  return type.replace(
    /\bstd::(?:__\w+::)?basic_([io])stream<(char|wchar_t),\s*std::(?:__\w+::)?char_traits<\2>\s*>/g,
    (_, direction, char) =>
      `std::${char === "char" ? "" : "w"}${direction}stream`,
  );
}

export function streamMemberOwner(method: CPlusPlusFunctionFact) {
  if (method.isStatic || method.parameterTypes.length !== 1) return;
  return /^(std::(?:__\w+::)?(?:basic_ostream<.+>|w?ostream))::operator<<$/
    .exec(
      method.qualifiedName,
    )?.[1] ??
    /^(std::(?:__\w+::)?(?:basic_istream<.+>|w?istream))::operator>>$/.exec(
      method.qualifiedName,
    )?.[1];
}

export function streamOperator(
  method: CPlusPlusFunctionFact,
  args: ExprNode[],
) {
  const name = method.qualifiedName.replace(/^std::__\w+::/, "std::");
  const member = streamMemberOwner(method);
  if (member && args.length === 2) return name.endsWith("<<") ? "<<" : ">>";
  const type = streamTypeName(method.parameterTypes[0] ?? "");
  if (args.length === 2 && method.parameterTypes.length === 2) {
    if (
      /^std::operator<<(?:<.+>)?$/.test(name) &&
      /^std::w?ostream\s*&$/.test(type)
    ) return "<<";
    if (
      /^std::operator>>(?:<.+>)?$/.test(name) &&
      /^std::w?istream\s*&$/.test(type)
    ) return ">>";
  }
  // Optimized libc++ inlines operator<<(const char*) into a counted write.
  // A partial write or an embedded NUL must retain the explicit length.
  if (
    /^std::__put_character_sequence<.+>$/.test(name) &&
    /^std::ostream\s*&$/.test(type) &&
    args.length === 3 && args[1] instanceof ConstExpr &&
    typeof args[1].value === "string" &&
    /^[\x01-\x7f]*$/.test(args[1].value) && args[2] instanceof ConstExpr &&
    Number(args[2].value) === args[1].value.length
  ) return "<<";
}

export function standardStream(expr: ExprNode): string | undefined {
  // A GOT load can retain the page displacement after the relocation
  // has already been resolved to the symbol of the complete slot.
  if (
    expr instanceof MemExpr && expr.expr instanceof BinaryExpr &&
    expr.expr.op === BinaryOperator.Add && expr.expr.left instanceof MemExpr &&
    expr.expr.right instanceof ConstExpr &&
    Number(expr.expr.right.value) >= 0 && Number(expr.expr.right.value) < 4096
  ) {
    expr = expr.expr.left;
  }
  const symbol = expr instanceof MemExpr
    ? expr.expr
    : expr instanceof UnaryExpr && expr.op === UnaryOperator.AddressOf
    ? expr.operand
    : undefined;
  if (!(symbol instanceof VarRefExpr)) return;
  const name = /^(?:reloc|obj|sym)\.std::(?:__\w+::)?(w?c(?:in|out|err|log))$/
    .exec(symbol.name);
  return name ? "std::" + name[1] : undefined;
}
