import {
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  type IRExpression,
  type IRRegister,
  memoryBitWidth,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "./IR.ts";
import type { AddressSemantics, IntegerSemantics } from "./IntegerSemantics.ts";

function sameInteger(a?: IntegerSemantics, b?: IntegerSemantics): boolean {
  if (!a || !b) return a === b;
  return a.bits === b.bits && a.signed === b.signed &&
    a.overflow === b.overflow && a.operandBits === b.operandBits;
}

function sameAddress(a?: AddressSemantics, b?: AddressSemantics): boolean {
  if (!a || !b) return a === b;
  return a.bits === b.bits && a.unit === b.unit && a.absolute === b.absolute;
}

function sameRead(a?: IRRegister, b?: IRRegister): boolean {
  if (!a || !b) return a === b;
  return a.name === b.name && a.size === b.size &&
    !!a.temporary === !!b.temporary && !!a.entry === !!b.entry &&
    a.readAt === b.readAt && a.typeInfo?.name === b.typeInfo?.name;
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
    return sameRead(left.register, right.register);
  }
  if (
    left instanceof ConstantExpression && right instanceof ConstantExpression
  ) {
    const x = left.constant, y = right.constant;
    return x.size === y.size && Object.is(x.value, y.value) &&
      x.typeInfo?.name === y.typeInfo?.name &&
      x.resolvedString === y.resolvedString;
  }
  if (left instanceof MemoryExpression && right instanceof MemoryExpression) {
    const x = left.memref, y = right.memref;
    return !x.hardwareRegister && !y.hardwareRegister &&
      memoryBitWidth(x) === memoryBitWidth(y) &&
      sameRead(x.base, y.base) && sameRead(x.index, y.index) &&
      x.offset === y.offset && x.scale === y.scale &&
      x.indexSignedBits === y.indexSignedBits &&
      x.addressMask === y.addressMask &&
      sameAddress(x.address, y.address) && x.symbol === y.symbol &&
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
