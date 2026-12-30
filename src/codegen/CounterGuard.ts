import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CastExpr,
  ConstExpr,
  IfNode,
  type LoopNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isComparisonOperator, negateExpression } from "../ast/Condition.ts";
import { typeShape } from "../types/CTypeParser.ts";
import { integerLimit } from "./IntegerLimits.ts";
import type { TypeInfo } from "../ir/IR.ts";

// An old-value test still updates the counter on the final, failed
// iteration. Keep both writes in the test, including the saved register.
export function counterGuard(
  loop: LoopNode,
  storage: (v: VarRefExpr) => string | TypeInfo | undefined,
) {
  if (
    loop.init || loop.iter || !(loop.condition instanceof ConstExpr) ||
    loop.condition.value !== 1
  ) return;
  const [copy, update, guard] = loop.body.statements;
  if (
    !(copy instanceof AssignmentNode) || copy.indirectStore ||
    !(copy.target instanceof VarRefExpr) ||
    !(update instanceof AssignmentNode) || update.indirectStore ||
    !(update.target instanceof VarRefExpr) ||
    !(guard instanceof IfNode) || guard.elseBlock || guard.swiftPattern ||
    guard.thenBlock.statements.length !== 1
  ) return;
  const [stop] = guard.thenBlock.statements;
  const test = guard.condition;
  const saved = copy.target, counter = update.target;
  if (
    !(stop instanceof BreakNode) || stop.loopLabel ||
    !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
    test.floating || test.floatCompareBits ||
    !(test.left instanceof VarRefExpr) || test.left.name !== saved.name ||
    !(test.right instanceof ConstExpr) || saved.name === counter.name
  ) return;
  const view = (v: VarRefExpr) => {
    const t = typeShape(storage(v));
    if (
      t && !t.pointerDepth && !t.arraySuffix && !/\bvolatile\b/.test(t.text) &&
      t.scalar?.category === "integer"
    ) return t.scalar;
  };
  const slot = view(counter);
  if (
    !slot || ![32, 64].includes(slot.bits) || view(saved)?.bits !== slot.bits
  ) return;
  const unmask = (v: AstNode) => {
    // Conversions to the exact slot width preserve the low bits.
    if (v instanceof CastExpr && v.toType.name === `uint${slot.bits}_t`) {
      v = v.expr;
    }
    if (
      v instanceof BinaryExpr && v.op === "&" && !v.floating &&
      (!v.integer || v.integer.bits >= slot.bits)
    ) {
      if (
        v.left instanceof ConstExpr && integerLimit(v.left, slot.bits, true)
      ) return v.right;
      if (
        v.right instanceof ConstExpr && integerLimit(v.right, slot.bits, true)
      ) return v.left;
    }
    return v;
  };
  const source = unmask(copy.value), step = unmask(update.value);
  if (
    !(source instanceof VarRefExpr) || source.name !== counter.name ||
    !(step instanceof BinaryExpr) || step.floating || step.address ||
    (step.op !== "+" && step.op !== "-") ||
    !(step.right instanceof ConstExpr) ||
    (step.integer && step.integer.bits < slot.bits)
  ) return;
  const input = unmask(step.left);
  if (
    !(input instanceof VarRefExpr) ||
    (input.name !== saved.name && input.name !== counter.name)
  ) return;
  const delta = Number(step.right.value) * (step.op === "+" ? 1 : -1);
  if (
    typeof step.right.value === "string" || step.right.address ||
    step.right.literalKind || Math.abs(delta) !== 1
  ) return;
  return {
    saved,
    counter,
    delta,
    slot,
    keep: negateExpression(test),
    body: new BlockNode(loop.body.addrRange, loop.body.statements.slice(3)),
  };
}
