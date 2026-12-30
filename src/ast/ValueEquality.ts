// Compare decoded operands. Repeated reads must refer to the same instruction.
// A storage comparison ignores instruction addresses, but never equates loads.
import {
  AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  NullishExpr,
  UnaryExpr,
  VarRefExpr,
} from "./HighLevelAST.ts";

export function sameAstValue(
  a: AstNode,
  b: AstNode,
  relation: "read" | "storage" | "copy" = "read",
): boolean {
  if (a === b) return true;
  if (
    !(a instanceof ExprNode && b instanceof ExprNode) || a.kind !== b.kind ||
    a.typeInfo?.name !== b.typeInfo?.name ||
    a.typeInfo?.size !== b.typeInfo?.size ||
    a.typeInfo?.signed !== b.typeInfo?.signed || a.javaType !== b.javaType ||
    a.integer?.bits !== b.integer?.bits ||
    a.integer?.operandBits !== b.integer?.operandBits ||
    a.integer?.signed !== b.integer?.signed ||
    a.address?.bits !== b.address?.bits ||
    a.address?.absolute !== b.address?.absolute
  ) return false;
  if (a instanceof NullishExpr && b instanceof NullishExpr) {
    return a.literalKind === b.literalKind;
  }
  if (a instanceof ConstExpr && b instanceof ConstExpr) {
    return Object.is(a.value, b.value) && a.literalKind === b.literalKind;
  }
  if (
    relation === "read" &&
    (a.addrRange[0] !== b.addrRange[0] || a.addrRange[1] !== b.addrRange[1])
  ) return false;
  const same = (x: AstNode, y: AstNode) => sameAstValue(x, y, relation);
  if (a instanceof VarRefExpr && b instanceof VarRefExpr) {
    return a.name === b.name && a.staticOwner === b.staticOwner &&
      a.typeName === b.typeName;
  }
  if (a instanceof BinaryExpr && b instanceof BinaryExpr) {
    return a.op === b.op && a.floating === b.floating &&
      a.floatCompareBits === b.floatCompareBits &&
      a.wrapsInteger === b.wrapsInteger && same(a.left, b.left) &&
      same(a.right, b.right);
  }
  if (a instanceof UnaryExpr && b instanceof UnaryExpr) {
    return a.op === b.op && same(a.operand, b.operand);
  }
  if (a instanceof CastExpr && b instanceof CastExpr) {
    return a.toType.name === b.toType.name && a.safeCast === b.safeCast &&
      a.registerTruncation === b.registerTruncation && same(a.expr, b.expr);
  }
  if (a instanceof CallExpr && b instanceof CallExpr) {
    return relation !== "storage" &&
      (relation === "copy" || a.callKind === "pure-intrinsic") &&
      a.callKind === b.callKind && a.func === b.func &&
      a.targetAddr === b.targetAddr && !a.callee && !b.callee && !a.receiver &&
      !b.receiver &&
      a.allocationType === b.allocationType &&
      a.args.length === b.args.length && a.args.every((arg, i) =>
        same(arg, b.args[i])
      );
  }
  return false;
}
