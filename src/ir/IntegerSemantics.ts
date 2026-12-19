/** Machine facts, independent of inferred source-language presentation types. */
export interface IntegerSemantics {
  readonly bits: number;
  readonly signed: boolean;
  readonly overflow: "wrap";
  /** ASR sign interpretation or rotate period; ESIL arithmetic itself is 64-bit. */
  readonly operandBits?: number;
}

export interface AddressSemantics {
  readonly bits: number;
  readonly unit: "bytes";
  /** Address retained when a numeric constant is displayed as a symbol. */
  readonly absolute?: number;
}

export function integerSemantics(
  bits: number,
  signed = false,
  operandBits?: number,
): IntegerSemantics {
  if (!Number.isInteger(bits) || bits < 1 || bits > 128) {
    throw Error(`invalid integer width ${bits}`);
  }
  if (
    operandBits !== undefined &&
    (!Number.isInteger(operandBits) || operandBits < 1 || operandBits > bits)
  ) {
    throw Error(`invalid operand width ${operandBits}`);
  }
  return Object.freeze({ bits, signed, overflow: "wrap", operandBits });
}

/** Interpret a stored bit pattern without relying on JavaScript bitwise coercion. */
export function integerValue(value: bigint, type: IntegerSemantics): bigint {
  return type.signed
    ? BigInt.asIntN(type.bits, value)
    : BigInt.asUintN(type.bits, value);
}

/** Read one complete machine integer without rounding wide values. */
export function integerFromBytes(
  bytes: readonly number[],
  offset: number,
  type: IntegerSemantics,
  littleEndian: boolean,
): bigint {
  const width = type.bits / 8;
  if (
    !Number.isInteger(width) || !Number.isSafeInteger(offset) ||
    offset < 0 || offset + width > bytes.length
  ) {
    throw Error("expected a complete byte range");
  }
  let raw = 0n;
  for (let i = 0; i < width; i++) {
    const at = offset + (littleEndian ? width - 1 - i : i);
    raw = raw * 256n + BigInt(bytes[at]);
  }
  return integerValue(raw, type);
}
