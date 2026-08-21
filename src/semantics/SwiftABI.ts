// Swift ABI value semantics shared by IR/AST recovery. This module describes
// how Swift values occupy machine words; it does not decide when the Swift
// language backend is active or how recovered expressions are rendered.

import {
  AstKind,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
} from "../ast/HighLevelAST.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";

const WORD_BITS = 64;
const WORD_MASK = (1n << BigInt(WORD_BITS)) - 1n;

/** Decode the inline, little-endian representation of a Swift small String. */
export function decodeSwiftSmallString(
  data: number | bigint,
  discriminator: number | bigint,
): string | undefined {
  const dataWord = unsignedWord(data);
  const discriminatorWord = unsignedWord(discriminator);
  if (dataWord === undefined || discriminatorWord === undefined) {
    return undefined;
  }

  const tag = Number(discriminatorWord >> 56n);
  if (tag < 0xe0 || tag > 0xef) return undefined;
  const length = tag & 0x0f;
  const dataLength = Math.min(length, 8);
  const tailLength = Math.max(0, length - dataLength);
  const head = decodeInlineBytes(dataWord, dataLength, 8);
  const tail = decodeInlineBytes(
    discriminatorWord & ((1n << 56n) - 1n),
    tailLength,
    7,
  );
  return head !== undefined && tail !== undefined ? head + tail : undefined;
}

/**
 * Zip the two word-wide expressions of a Swift String into one source value.
 * Matching csel/ternary trees become a single conditional tree whose leaves
 * are String literals. A partial or mismatched pair is left untouched.
 */
export function lowerSwiftSmallStringValue(
  data: ExprNode,
  discriminator: ExprNode,
  sameCondition: (left: ExprNode, right: ExprNode) => boolean =
    equivalentCondition,
): ExprNode | undefined {
  if (
    data.kind === AstKind.Conditional &&
    discriminator.kind === AstKind.Conditional
  ) {
    const dataChoice = data as ConditionalExpr;
    const discriminatorChoice = discriminator as ConditionalExpr;
    if (!sameCondition(dataChoice.condition, discriminatorChoice.condition)) {
      return undefined;
    }
    const whenTrue = lowerSwiftSmallStringValue(
      dataChoice.whenTrue,
      discriminatorChoice.whenTrue,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      dataChoice.whenFalse,
      discriminatorChoice.whenFalse,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      dataChoice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (data.kind === AstKind.Conditional) {
    const choice = data as ConditionalExpr;
    const whenTrue = lowerSwiftSmallStringValue(
      choice.whenTrue,
      discriminator,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      choice.whenFalse,
      discriminator,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      choice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (discriminator.kind === AstKind.Conditional) {
    const choice = discriminator as ConditionalExpr;
    const whenTrue = lowerSwiftSmallStringValue(
      data,
      choice.whenTrue,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      data,
      choice.whenFalse,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      choice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (data.kind !== AstKind.Const || discriminator.kind !== AstKind.Const) {
    return undefined;
  }
  const text = decodeSwiftSmallString(
    (data as ConstExpr).value as number,
    (discriminator as ConstExpr).value as number,
  );
  return text === undefined
    ? undefined
    : new ConstExpr(span(data, discriminator), text, swiftStringTypeInfo());
}

/** Combine the `(data, discriminator)` words returned for a Swift String. */
export function combineSwiftSmallStringReturn(
  parts: readonly ExprNode[],
  sameCondition?: (left: ExprNode, right: ExprNode) => boolean,
): ExprNode | undefined {
  return parts.length === 2
    ? lowerSwiftSmallStringValue(parts[0], parts[1], sameCondition)
    : undefined;
}

/** Number of scalar ABI words occupied by a direct Swift return value. */
export function swiftABIReturnWordCount(
  type: Pick<TypeInfo, "name" | "size"> | undefined,
  wordBits = WORD_BITS,
): number | undefined {
  if (!type) return undefined;
  if (type.name === "Void" || type.name === "void") return 0;
  if (type.name !== "String") return 1;
  if (!Number.isInteger(wordBits) || wordBits <= 0) return undefined;
  return Math.ceil(type.size / wordBits);
}

function integerValue(value: number | bigint): bigint | undefined {
  if (typeof value === "bigint") return value;
  return Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

function unsignedWord(value: number | bigint): bigint | undefined {
  const integer = integerValue(value);
  return integer === undefined ? undefined : integer & WORD_MASK;
}

function decodeInlineBytes(
  value: bigint,
  length: number,
  capacity: number,
): string | undefined {
  let text = "";
  for (let index = 0; index < capacity; index++) {
    const byte = Number((value >> BigInt(index * 8)) & 0xffn);
    if (index >= length) {
      if (byte !== 0) return undefined;
      continue;
    }
    if (byte < 0x20 || byte > 0x7e) return undefined;
    text += String.fromCharCode(byte);
  }
  return text;
}

function equivalentCondition(left: ExprNode, right: ExprNode): boolean {
  if (left === right) return true;
  return left.kind === right.kind &&
    left.addrRange[0] === right.addrRange[0] &&
    left.addrRange[1] === right.addrRange[1] &&
    left.toString() === right.toString();
}

function span(left: ExprNode, right: ExprNode): [number, number] {
  return [
    Math.min(left.addrRange[0], right.addrRange[0]),
    Math.max(left.addrRange[1], right.addrRange[1]),
  ];
}
