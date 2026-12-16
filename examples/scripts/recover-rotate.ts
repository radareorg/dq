import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// A custom AST pass: keep machine rotates readable and avoid duplicated operands.
pdq.on("beforeRender", ({ ast }) => {
  const {
    BinaryExpr,
    CastExpr,
    ConstExpr,
    VarRefExpr,
    CallExpr,
    rewriteExpressions,
  } = pdq.ast;
  const { BinaryOperator: op } = pdq.ir;
  const typeOf = (value: InstanceType<typeof VarRefExpr>) =>
    ast.signature.parameters.find((parameter) => parameter.name === value.name)
      ?.type ?? value.typeInfo;
  const variable = (value: InstanceType<typeof BinaryExpr>["left"]) => {
    if (value instanceof VarRefExpr) return value;
    if (value instanceof CastExpr && value.expr instanceof VarRefExpr) {
      const type = typeOf(value.expr);
      if (value.toType.name === type?.name) {
        return value.expr;
      }
    }
  };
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
          !(left instanceof BinaryExpr && right instanceof BinaryExpr) ||
          left.op !== op.Shl || right.op !== op.Shr
        ) continue;
        const leftValue = variable(left.left);
        const rightValue = variable(right.left);
        const type = leftValue && typeOf(leftValue);
        if (
          leftValue && leftValue.name === rightValue?.name &&
          !/\bvolatile\b/.test(type?.name ?? "") &&
          !/\bvolatile\b/.test(right.left.typeInfo?.name ?? "") &&
          left.right instanceof ConstExpr && right.right instanceof ConstExpr &&
          typeof left.right.value === "number" &&
          typeof right.right.value === "number" &&
          left.right.value + right.right.value === type?.size
        ) {
          value = leftValue;
          count = left.right;
          direction = "rotl";
        }
      }
    }
    const bits = (value instanceof VarRefExpr ? typeOf(value) : value.typeInfo)
      ?.size;
    if (
      !direction || (bits !== 32 && bits !== 64) ||
      !(count instanceof ConstExpr) ||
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
