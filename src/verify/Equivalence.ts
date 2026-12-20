import {
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { Contract } from "./Contract.ts";
import { operations } from "./IntegerIR.ts";

// Project only operations that commute with low-bit truncation. For example,
// the low 32 bits of a 64-bit add agree with adding the low 32-bit operands.
// A right shift, division or narrowing below the observed width does not.
export function returnContract(ast: FunctionNode): Contract {
  const { signature, body } = ast;
  const bits = signature.returnType.size;
  if (
    (bits !== 32 && bits !== 64) || signature.returnType.isPointer ||
    !/^u?int(32|64)_t$/.test(signature.returnType.name) ||
    signature.indirectResultStorage ||
    signature.returnTypes?.length ||
    (signature.returnRegisterWriteWidth !== undefined &&
      signature.returnRegisterWriteWidth !== bits)
  ) throw Error("expected a direct integer return of known width");
  const [ret] = body.statements;
  if (
    body.statements.length !== 1 || !(ret instanceof ReturnNode) || !ret.expr
  ) throw Error("expected a single return expression");
  const width = bits;
  function lower(node: AstNode): string {
    if (
      node instanceof ConstExpr && !node.literalKind &&
      (typeof node.value === "bigint" ||
        typeof node.value === "number" && Number.isSafeInteger(node.value))
    ) {
      return String(BigInt.asUintN(width, BigInt(node.value)));
    }
    const type = node.typeInfo;
    if (
      !type || type.isPointer || type.isArray ||
      !/^u?int(32|64)_t$/.test(type.name) || !type.size || type.size < width
    ) throw Error("unsupported AST operand type");
    if (node instanceof CastExpr && !node.safeCast) return lower(node.expr);
    if (node instanceof VarRefExpr) {
      const params = signature.parameters.filter((p) => p.name === node.name);
      const storage = params[0]?.storage;
      if (
        params.length !== 1 || typeof storage !== "string" ||
        !/^[xw]([0-9]|[12][0-9]|30)$/.test(storage) ||
        (storage[0] === "w" && width === 64) ||
        (params[0].type.size ?? 0) < width
      ) throw Error("missing unambiguous entry storage for " + node.name);
      return (width === 32 ? "w" : "x") + storage.slice(1);
    }
    if (
      node instanceof BinaryExpr && !node.floating && operations.has(node.op)
    ) {
      if (node.integer && node.integer.bits < width) {
        throw Error("narrow arithmetic in AST");
      }
      return `(${lower(node.left)} ${node.op} ${lower(node.right)})`;
    }
    throw Error("unsupported return expression");
  }
  return { bits, returns: lower(ret.expr) };
}
