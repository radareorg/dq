import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "./IR.ts";
import { BinaryOperator } from "./IRTypes.ts";
import { type IntegerSemantics, integerValue } from "./IntegerSemantics.ts";

/** Never turn an already rounded or noninteger Number into an exact fact. */
export function exactInteger(value: number | bigint): bigint | undefined {
  return typeof value === "bigint"
    ? value
    : Number.isSafeInteger(value)
    ? BigInt(value)
    : undefined;
}

/** Split integer base +/- constant. Preserve the literal for arithmetic.
 * Only expose a numeric displacement when an IR memory operand can hold it. */
export function constantAdjustment(expr: IRExpression | null | undefined) {
  if (!(expr instanceof BinaryOpExpression) || expr.floating) return;
  const { op } = expr;
  if (op !== BinaryOperator.Add && op !== BinaryOperator.Sub) return;
  let { left, right } = expr;
  if (op === BinaryOperator.Add && left instanceof ConstantExpression) {
    [left, right] = [right, left];
  }
  if (!(right instanceof ConstantExpression) || !right.integer) return;
  const amount = right.constant.value;
  const n = Number(amount);
  const offset = Number.isSafeInteger(n)
    ? op === BinaryOperator.Sub ? -n : n
    : undefined;
  if (offset === undefined && typeof amount !== "bigint") return;
  return { base: left, op, amount, offset } as const;
}

function validWidth(width: number): boolean {
  return Number.isSafeInteger(width) && width > 0;
}

function foldedInteger(value: bigint, width: number): IRConstant | undefined {
  // IR constants have a width but no unambiguous signedness. Preserve
  // exact signed/unsigned values that fit; leave overflow visible rather
  // than guessing whether to wrap or sign-extend it.
  const bits = BigInt(width);
  if (value < -(1n << (bits - 1n)) || value >= (1n << bits)) {
    return undefined;
  }
  const safe = value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER);
  return new IRConstant(safe ? Number(value) : value, width);
}

/** Fold integer operations without JavaScript's 32-bit bitwise coercions. */
export function foldIntegerBinary(
  op: string,
  left: IRConstant,
  right: IRConstant,
  semantics?: IntegerSemantics,
): IRConstant | undefined {
  if (semantics) return foldMachineInteger(op, left, right, semantics);
  const l = exactInteger(left.value);
  const r = exactInteger(right.value);
  const width = left.size;
  if (l === undefined || r === undefined || !validWidth(width)) {
    return undefined;
  }
  let result: bigint;
  switch (op) {
    case BinaryOperator.Add:
      result = l + r;
      break;
    case BinaryOperator.Sub:
      result = l - r;
      break;
    case BinaryOperator.Mul:
      result = l * r;
      break;
    case BinaryOperator.Div:
      if (r === 0n) return undefined;
      result = l / r;
      break;
    case BinaryOperator.Mod:
      if (r === 0n) return undefined;
      result = l % r;
      break;
    case BinaryOperator.And:
      result = l & r;
      break;
    case BinaryOperator.Or:
      result = l | r;
      break;
    case BinaryOperator.Xor:
      result = l ^ r;
      break;
    case BinaryOperator.Shl:
      // ESIL's explicit masks handle architecture-specific counts.
      // Do not apply JavaScript's implicit modulo-32 shift count.
      if (r < 0n || r >= BigInt(width)) return undefined;
      result = l << r;
      break;
    case BinaryOperator.Shr:
    case BinaryOperator.UShr:
      if (r < 0n || r >= BigInt(width)) return undefined;
      result = BigInt.asUintN(width, l) >> r;
      break;
    default:
      return undefined;
  }
  return foldedInteger(result, width);
}

function foldMachineInteger(
  op: string,
  left: IRConstant,
  right: IRConstant,
  type: IntegerSemantics,
): IRConstant | undefined {
  const rawLeft = exactInteger(left.value),
    rawRight = exactInteger(right.value);
  if (rawLeft === undefined || rawRight === undefined) return undefined;
  const leftBits = BigInt.asUintN(left.size, rawLeft),
    rightBits = BigInt.asUintN(right.size, rawRight);
  const l = integerValue(leftBits, type), r = integerValue(rightBits, type);
  const unsigned = BigInt.asUintN(type.bits, leftBits);
  const count = BigInt.asUintN(type.bits, rightBits);
  const width = BigInt(type.bits);
  let result: bigint;
  switch (op) {
    case BinaryOperator.SignExt:
      result = count >= width
        ? unsigned
        : BigInt.asIntN(Number(count), unsigned);
      break;
    case BinaryOperator.Ctz: {
      const bits = count > width ? width : count;
      let value = BigInt.asUintN(Number(bits), unsigned);
      result = value ? 0n : bits;
      while (value && !(value & 1n)) {
        value >>= 1n;
        result++;
      }
      break;
    }
    case BinaryOperator.Clz: {
      const bits = count > 64n ? 64n : count;
      let value = BigInt.asUintN(Number(bits), unsigned);
      result = bits;
      while (value) {
        value >>= 1n;
        result--;
      }
      break;
    }
    case BinaryOperator.Add:
      result = l + r;
      break;
    case BinaryOperator.Sub:
      result = l - r;
      break;
    case BinaryOperator.Mul:
      result = l * r;
      break;
    case BinaryOperator.Div:
    case BinaryOperator.SDiv:
      if (!r) return undefined;
      result = l / r;
      break;
    case BinaryOperator.Mod:
    case BinaryOperator.SMod:
      if (!r) return undefined;
      result = l % r;
      break;
    case BinaryOperator.And:
      result = l & r;
      break;
    case BinaryOperator.Or:
      result = l | r;
      break;
    case BinaryOperator.Xor:
      result = l ^ r;
      break;
    case BinaryOperator.Shl:
      result = count >= width ? 0n : unsigned << count;
      break;
    case BinaryOperator.Shr:
    case BinaryOperator.UShr:
      result = count >= width ? 0n : unsigned >> count;
      break;
    case BinaryOperator.Sar: {
      const signed = BigInt.asIntN(type.operandBits ?? type.bits, rawLeft);
      result = count >= width ? signed < 0n ? -1n : 0n : signed >> count;
      break;
    }
    case BinaryOperator.RotL:
    case BinaryOperator.RotR: {
      const period = BigInt(type.operandBits ?? type.bits);
      const shift = count % period, reverse = (period - shift) % period;
      result = op === BinaryOperator.RotL
        ? (unsigned << shift) | (unsigned >> reverse)
        : (unsigned >> shift) | (unsigned << reverse);
      break;
    }
    case BinaryOperator.Eq:
      result = l === r ? 1n : 0n;
      break;
    case BinaryOperator.Ne:
      result = l !== r ? 1n : 0n;
      break;
    case BinaryOperator.Lt:
      result = l < r ? 1n : 0n;
      break;
    case BinaryOperator.Le:
      result = l <= r ? 1n : 0n;
      break;
    case BinaryOperator.Gt:
      result = l > r ? 1n : 0n;
      break;
    case BinaryOperator.Ge:
      result = l >= r ? 1n : 0n;
      break;
    default:
      return undefined;
  }
  const normalized = integerValue(result, type);
  const safe = normalized >= BigInt(Number.MIN_SAFE_INTEGER) &&
    normalized <= BigInt(Number.MAX_SAFE_INTEGER);
  return new IRConstant(safe ? Number(normalized) : normalized, type.bits);
}

export function foldIntegerUnary(
  op: string,
  operand: IRConstant,
): IRConstant | undefined {
  const v = exactInteger(operand.value);
  const width = operand.size;
  if (v === undefined || !validWidth(width)) return undefined;
  let result: bigint;
  switch (op) {
    case "popcnt": {
      let value = BigInt.asUintN(Math.min(width, 64), v);
      result = 0n;
      while (value) {
        value &= value - 1n;
        result++;
      }
      return new IRConstant(Number(result), 64);
    }
    case "-":
      result = -v;
      break;
    case "~":
      result = ~v;
      break;
    case "!":
      result = v === 0n ? 1n : 0n;
      break;
    default:
      return undefined;
  }
  return foldedInteger(result, width);
}

/** Evaluate a complete integer expression without rewriting or replaying reads. */
export function foldIntegerExpression(
  expr: IRExpression,
  arch: ArchModel,
): ConstantExpression | undefined {
  if (expr instanceof ConstantExpression) {
    return expr.integer ? expr : undefined;
  }
  if (
    expr instanceof RegisterExpression && expr.integer &&
    !expr.register.temporary &&
    arch.isZeroRegister(expr.register.name)
  ) {
    return new ConstantExpression(new IRConstant(0, expr.register.size));
  }
  let value: IRConstant | undefined;
  if (expr instanceof BinaryOpExpression && !expr.floating) {
    const left = foldIntegerExpression(expr.left, arch);
    if (!left) return;
    const right = foldIntegerExpression(expr.right, arch);
    value = right &&
      foldIntegerBinary(expr.op, left.constant, right.constant, expr.integer);
  } else if (expr instanceof UnaryOpExpression && !expr.floating) {
    const operand = foldIntegerExpression(expr.operand, arch);
    value = operand && foldIntegerUnary(expr.op, operand.constant);
  }
  return value && new ConstantExpression(value);
}
