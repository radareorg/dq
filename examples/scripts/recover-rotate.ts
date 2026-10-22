import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// A custom AST pass: keep machine rotates readable and avoid duplicated operands.
pdq.on("beforeRender", ({ ast }) => {
  const { BinaryExpr, ConstExpr, VarRefExpr, CallExpr, rewriteExpressions } =
    pdq.ast;
  const { BinaryOperator: op } = pdq.ir;
  rewriteExpressions(ast, (expr) => {
    if (!(expr instanceof BinaryExpr)) return expr;
    let value = expr.left;
    let count = expr.right;
    let direction = expr.op === op.RotL
      ? "rotl"
      : expr.op === op.RotR
      ? "rotr"
      : undefined;
    if (expr.op === op.Or) {
      for (
        const [left, right] of [[expr.left, expr.right], [
          expr.right,
          expr.left,
        ]]
      ) {
        if (
          left instanceof BinaryExpr && right instanceof BinaryExpr &&
          left.op === op.Shl && right.op === op.Shr &&
          left.left instanceof VarRefExpr && right.left instanceof VarRefExpr &&
          left.left.name === right.left.name &&
          !/\bvolatile\b/.test(left.left.typeInfo?.name ?? "") &&
          !/\bvolatile\b/.test(right.left.typeInfo?.name ?? "") &&
          left.right instanceof ConstExpr && right.right instanceof ConstExpr &&
          typeof left.right.value === "number" &&
          typeof right.right.value === "number" &&
          left.left.typeInfo?.size === right.left.typeInfo?.size &&
          left.right.value + right.right.value === left.left.typeInfo?.size
        ) {
          value = left.left;
          count = left.right;
          direction = "rotl";
        }
      }
    }
    const bits = value.typeInfo?.size;
    if (
      !direction || ![32, 64].includes(bits) || !(count instanceof ConstExpr) ||
      typeof count.value !== "number" || !Number.isInteger(count.value) ||
      count.value <= 0 || count.value >= bits
    ) return expr;
    const rotate = new CallExpr(expr.addrRange, `${direction}${bits}`, [
      value,
      count,
    ], expr.typeInfo);
    rotate.annotation = expr.annotation;
    return rotate;
  });
});
