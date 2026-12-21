import {
  type AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConditionalExpr,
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
  const [ret] = body.statements;
  if (
    body.statements.length !== 1 || !(ret instanceof ReturnNode) || !ret.expr
  ) throw Error("expected a single return expression");
  const tail = ret.expr instanceof CallExpr && ret.expr.callKind === "b" &&
      !ret.expr.callee
    ? ret.expr
    : undefined;
  const bits = tail ? 64 : signature.returnType.size;
  if (bits !== 32 && bits !== 64) throw Error("unknown return width");
  if (
    !tail && (
      signature.returnType.isPointer ||
      !/^u?int(32|64)_t$/.test(signature.returnType.name) ||
      signature.indirectResultStorage ||
      signature.returnTypes?.length ||
      (signature.returnRegisterWriteWidth !== undefined &&
        signature.returnRegisterWriteWidth !== bits)
    )
  ) throw Error("expected a direct integer return of known width");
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
    const bytePointer = tail && type?.isPointer && type.size === 64 &&
      type.underlyingType?.size === 8;
    if (
      !bytePointer && (
        !type || type.isPointer || type.isArray ||
        !/^u?int(32|64)_t$/.test(type.name) || !type.size || type.size < width
      )
    ) throw Error("unsupported AST operand type");
    if (node instanceof ConditionalExpr) {
      const cmp = node.condition;
      // Truncating either side of an ordered comparison changes its truth.
      if (
        !(cmp instanceof BinaryExpr) || cmp.floating || cmp.floatCompareBits ||
        cmp.integer?.bits !== width ||
        !["==", "!=", "<", "<=", ">", ">="].includes(cmp.op)
      ) {
        throw Error("expected a same-width integer comparison");
      }
      const op = cmp.integer.signed && /^[<>]/.test(cmp.op)
        ? "s" + cmp.op
        : cmp.op;
      return `((${lower(cmp.left)} ${op} ${lower(cmp.right)}) ? ${
        lower(node.whenTrue)
      } : ${lower(node.whenFalse)})`;
    }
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
  if (tail) {
    if (
      tail.targetAddr === undefined || !tail.args.length ||
      tail.args.length > 8 ||
      tail.argumentStorage?.some((reg, i) => reg !== "x" + i)
    ) {
      throw Error(
        "expected a direct tail call with integer register arguments",
      );
    }
    return {
      bits: 64,
      tail: {
        target: "0x" + tail.targetAddr.toString(16),
        args: tail.args.map(lower),
      },
    };
  }
  return { bits, returns: lower(ret.expr) };
}
