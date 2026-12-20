/** Bit-size type (8,16,32,64, etc.) */
export type BitSize = number;

// -----------------------------------------------------------------------------
//  TYPE INFORMATION
// -----------------------------------------------------------------------------
/** Rich type metadata for variables, expressions, and operands */
export class TypeInfo {
  declare conflictingPointerTypes?: boolean;
  /** Explicit signedness; absent means the name decides. */
  declare signed?: boolean;
  constructor(
    public name: string,
    public size: BitSize,
    public isPointer = false,
    public isArray = false,
    public arraySize?: number,
    public underlyingType?: TypeInfo,
  ) {}

  /** Pointer width belongs to the target. Zero means no width evidence. */
  static pointer(
    to: TypeInfo,
    bits: BitSize = 0,
    name = to.name + "*",
  ): TypeInfo {
    return new TypeInfo(name, bits, true, false, undefined, to);
  }

  static array(element: TypeInfo, length?: number): TypeInfo {
    const bits = element.size * (length ?? 0);
    return new TypeInfo(
      `${element.name}[${length ?? ""}]`,
      Number.isSafeInteger(bits) ? bits : 0,
      false,
      true,
      length,
      element,
    );
  }

  /** Create an integer type (signed/unsigned) */
  static integer(bits: BitSize, signed = true): TypeInfo {
    return new TypeInfo((signed ? "int" : "uint") + bits + "_t", bits);
  }

  static float(bits: 32 | 64): TypeInfo {
    return new TypeInfo(bits === 32 ? "float" : "double", bits);
  }

  /** The boolean result type of a comparison or logical operator. */
  static boolean(): TypeInfo {
    return new TypeInfo("bool", 8);
  }

  toString(): string {
    if (this.isArray) {
      return `${this.underlyingType?.toString() || this.name}[${
        this.arraySize ?? ""
      }]`;
    }
    return this.name;
  }
}

// -----------------------------------------------------------------------------
//  OPERANDS
// -----------------------------------------------------------------------------
/** Operand base interface */
export interface IROperand {
  readonly typeInfo?: TypeInfo;
  toString(): string;
}

/** Register operand */
export class IRRegister implements IROperand {
  /** Lifter-owned value storage, independent of the machine register bank. */
  temporary?: boolean;
  /**
   * This read sees the register's value from function entry: no definition
   * reaches it on any path. Reaching-definitions sets it when freezing a
   * value so that a later overwrite of the register cannot change what the
   * frozen read meant (`x0 = x1 + N; x1 = x8 + N` keeps x0 on the OLD x1).
   */
  entry?: boolean;
  /**
   * Address of the instruction that froze this read while the register's
   * value was unknown (killed by a call or a merge). The read only means
   * "the register at that point": a consumer at a later address must check
   * the register was not rewritten in between before spelling it.
   */
  readAt?: number;
  constructor(
    public name: string,
    public size: BitSize,
    public typeInfo?: TypeInfo,
  ) {}
  toString(): string {
    return this.name;
  }
}

/** Constant operand */
export class IRConstant implements IROperand {
  enumHint?: { type: string; member: string };
  asciiString?: string;
  doubleValue?: number;
  public integerFormat?: import("./IntegerFormat.ts").IntegerFormat;
  constructor(
    public value: number | bigint,
    public size: BitSize,
    public typeInfo?: TypeInfo,
  ) {}
  // Optional resolved string metadata (when constant represents an address to data)
  public resolvedString?: string;
  toString(): string {
    if (this.resolvedString !== undefined) return `"${this.resolvedString}"`;
    return typeof this.value === "bigint"
      ? `0x${this.value.toString(16)}`
      : this.value.toString();
  }
}
