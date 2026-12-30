import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  type IRExpression,
  memoryBitWidth,
  MemoryExpression,
  NullishExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "./IR.ts";
import type { AddressSemantics, IntegerSemantics } from "./IntegerSemantics.ts";
import { BinaryOperator } from "./IRTypes.ts";
import { exactInteger } from "./ConstantFolding.ts";
import { sameMemoryAddress, sameRegisterRead } from "./Storage.ts";

/** An integer difference or XOR of equal reads is zero. Mixed register
 * views only cancel if the mask discards every unshared bit. */
export function cancelledRegisterBits(
  expr: IRExpression,
  arch: ArchModel,
): number | undefined {
  if (!(expr instanceof BinaryOpExpression) || expr.floating) return;
  let op = expr;
  let mask: ConstantExpression | undefined;
  if (expr.op === BinaryOperator.And) {
    const [inner, outer] = expr.right instanceof ConstantExpression
      ? [expr.left, expr.right]
      : [expr.right, expr.left];
    if (
      !(inner instanceof BinaryOpExpression) ||
      !(outer instanceof ConstantExpression)
    ) return;
    op = inner;
    mask = outer;
  }
  if (
    op.floating ||
    (op.op !== BinaryOperator.Xor && op.op !== BinaryOperator.Sub) ||
    !(op.left instanceof RegisterExpression) ||
    !(op.right instanceof RegisterExpression)
  ) return;
  const a = op.left.register, b = op.right.register;
  const bits = Math.min(a.size, b.size);
  if (!sameRegisterRead(a, b, arch, mask ? bits : undefined)) return;
  if (mask && exactInteger(mask.constant.value) !== (1n << BigInt(bits)) - 1n) {
    return;
  }
  return bits;
}

/** SameValue for IR constants, including NaN and the sign of floating zero. */
function sameConstant(a: number | bigint, b: number | bigint): boolean {
  if (typeof a !== "number" || typeof b !== "number") return a === b;
  if (a !== b) return Number.isNaN(a) && Number.isNaN(b);
  return a !== 0 || 1 / a === 1 / b;
}

function sameInteger(a?: IntegerSemantics, b?: IntegerSemantics): boolean {
  if (!a || !b) return a === b;
  return a.bits === b.bits && a.signed === b.signed &&
    a.overflow === b.overflow && a.operandBits === b.operandBits;
}

function sameAddress(a?: AddressSemantics, b?: AddressSemantics): boolean {
  if (!a || !b) return a === b;
  return a.bits === b.bits && a.unit === b.unit && a.absolute === b.absolute;
}

/** Agreement at a dataflow join. Only compare values whose semantics we know. */
export function sameIRValue(
  left: IRExpression | null | undefined,
  right: IRExpression | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  // Substituting a register into multiple operands creates a DAG. Compare
  // each pair once, without expanding shared values into an exponential tree.
  const pending: [IRExpression, IRExpression][] = [];
  const seen = new Map<IRExpression, Set<IRExpression>>();
  function pair(a?: IRExpression, b?: IRExpression): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    let peers = seen.get(a);
    if (!peers) {
      peers = new Set();
      seen.set(a, peers);
    }
    if (!peers.has(b)) {
      peers.add(b);
      pending.push([a, b]);
    }
    return true;
  }
  if (!sameNode(left, right, pair)) return false;
  while (pending.length) {
    const [a, b] = pending.pop()!;
    if (!sameNode(a, b, pair)) return false;
  }
  return true;
}

function sameNode(
  left: IRExpression,
  right: IRExpression,
  pair: (a?: IRExpression, b?: IRExpression) => boolean,
): boolean {
  if (
    !sameInteger(left.integer, right.integer) ||
    !sameAddress(left.address, right.address)
  ) return false;

  if (
    left instanceof RegisterExpression && right instanceof RegisterExpression
  ) {
    return sameRegisterRead(left.register, right.register);
  }
  if (left instanceof NullishExpression && right instanceof NullishExpression) {
    return left.literalKind === right.literalKind;
  }
  if (
    left instanceof ConstantExpression && right instanceof ConstantExpression
  ) {
    const x = left.constant, y = right.constant;
    return x.size === y.size && sameConstant(x.value, y.value) &&
      x.typeInfo?.name === y.typeInfo?.name &&
      x.resolvedString === y.resolvedString;
  }
  if (left instanceof MemoryExpression && right instanceof MemoryExpression) {
    const x = left.memref, y = right.memref;
    return !x.hardwareRegister && !y.hardwareRegister &&
      memoryBitWidth(x) === memoryBitWidth(y) &&
      sameMemoryAddress(x, y) && x.symbol === y.symbol &&
      x.typeInfo?.name === y.typeInfo?.name;
  }
  if (left instanceof UnaryOpExpression && right instanceof UnaryOpExpression) {
    return left.op === right.op && left.floating === right.floating &&
      pair(left.operand, right.operand);
  }
  if (
    left instanceof BinaryOpExpression && right instanceof BinaryOpExpression
  ) {
    return left.op === right.op && left.floating === right.floating &&
      pair(left.left, right.left) &&
      pair(left.right, right.right);
  }
  if (
    left instanceof ConditionalExpression &&
    right instanceof ConditionalExpression
  ) {
    return pair(left.condition, right.condition) &&
      pair(left.whenTrue, right.whenTrue) &&
      pair(left.whenFalse, right.whenFalse);
  }
  if (
    left instanceof ConversionExpression &&
    right instanceof ConversionExpression
  ) {
    return left.operation === right.operation &&
      pair(left.size, right.size) &&
      pair(left.value, right.value);
  }
  if (
    left instanceof OpaqueValueExpression &&
    right instanceof OpaqueValueExpression
  ) {
    return left.producer === right.producer &&
      left.operands.length === right.operands.length &&
      left.operands.every((operand, i) => pair(operand, right.operands[i]));
  }
  // Source values, unknowns and effects require the same producer object.
  return false;
}
