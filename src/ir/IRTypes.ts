// src/ir/IRTypes.ts
// -----------------------------------------------------------------------------
//  SHARED TYPES AND CONSTANTS
// -----------------------------------------------------------------------------
//  Operators, ESIL operator tables, stack argument layouts, the type
//  metadata contract and function signatures.
// -----------------------------------------------------------------------------

import type { VariableReference } from "../r2/RadareInterface.ts";
import type { BitSize, TypeInfo } from "./IR.ts";

export enum UnaryOperator {
  PopCount = "popcnt",
  Neg = "-", // arithmetic negation
  BitwiseNot = "~", // bitwise not
  LogicalNot = "!", // logical not
  AddressOf = "&", // address of an lvalue
  TypeOf = "typeof ",
  Delete = "delete ",
}

export enum BinaryOperator {
  // arithmetic
  Add = "+",
  Sub = "-",
  Mul = "*",
  Div = "/",
  Mod = "%",
  // bitwise
  And = "&",
  Or = "|",
  Xor = "^",
  Shl = "<<",
  Shr = ">>",
  UShr = ">>>",
  // logical
  LogAnd = "&&",
  LogOr = "||",
  Coalesce = "??",
  // comparison
  Eq = "==",
  Ne = "!=",
  StrictEq = "===",
  StrictNe = "!==",
  Lt = "<",
  Le = "<=",
  Gt = ">",
  Ge = ">=",
  InstanceOf = "instanceof",
  In = "in",
  // extended ops lifted from ESIL; CCodeGenerator renders these specially
  SDiv = "~/", // signed division
  SMod = "~%", // signed modulo
  Sar = "asr", // arithmetic (sign-preserving) shift right
  RotL = "rol", // rotate left
  RotR = "ror", // rotate right
  SignExt = "signext", // sign-extend left operand from right-operand bit width
  Clz = "clz", // count leading zeroes in the specified low bits
}

// Extension lifters can supply operators outside the source AST vocabulary.
export const unaryOps: ReadonlyMap<string, UnaryOperator> = new Map(
  Object.values(UnaryOperator).map((op) => [op, op]),
);
export const binaryOps: ReadonlyMap<string, BinaryOperator> = new Map(
  Object.values(BinaryOperator).map((op) => [op, op]),
);

/** true if op is commutative */
export function isCommutative(op: BinaryOperator): boolean {
  switch (op) {
    case BinaryOperator.Add:
    case BinaryOperator.Mul:
    case BinaryOperator.And:
    case BinaryOperator.Or:
    case BinaryOperator.Xor:
    case BinaryOperator.LogAnd:
    case BinaryOperator.LogOr:
    case BinaryOperator.Eq:
    case BinaryOperator.Ne:
      return true;
    default:
      return false;
  }
}

/** flip relational direction (< -> >, <= -> >=, etc.) */
export function flipRelation(op: BinaryOperator): BinaryOperator {
  switch (op) {
    case BinaryOperator.Lt:
      return BinaryOperator.Gt;
    case BinaryOperator.Le:
      return BinaryOperator.Ge;
    case BinaryOperator.Gt:
      return BinaryOperator.Lt;
    case BinaryOperator.Ge:
      return BinaryOperator.Le;
    default:
      return op;
  }
}

// ESIL token mappings (verified against radare2 libr/esil/esil_ops.c).
// Note: `~` is SIGNEXT (binary, handled in EsilParser), NOT bitwise-not.
// `==` (cmp) and `!=` (negate-assign) are NOT value-producing binary ops in
// ESIL; they are handled specially by EsilParser and must not be listed here.
export const ESIL_TO_UNARY: Record<string, UnaryOperator> = {
  "!": UnaryOperator.LogicalNot,
  "POPCNT": UnaryOperator.PopCount,
};
export const ESIL_TO_BINARY: Record<string, BinaryOperator> = {
  "+": BinaryOperator.Add,
  "-": BinaryOperator.Sub,
  "*": BinaryOperator.Mul,
  "/": BinaryOperator.Div,
  "%": BinaryOperator.Mod,
  "~/": BinaryOperator.SDiv,
  "~%": BinaryOperator.SMod,
  "&": BinaryOperator.And,
  "|": BinaryOperator.Or,
  "^": BinaryOperator.Xor,
  "<<": BinaryOperator.Shl,
  "LSL": BinaryOperator.Shl,
  ">>": BinaryOperator.Shr,
  "LSR": BinaryOperator.Shr,
  "ASR": BinaryOperator.Sar,
  "CLZ": BinaryOperator.Clz,
  "ROR": BinaryOperator.RotR,
  "ROL": BinaryOperator.RotL,
  "<": BinaryOperator.Lt,
  "<=": BinaryOperator.Le,
  ">": BinaryOperator.Gt,
  ">=": BinaryOperator.Ge,
  "&&": BinaryOperator.LogAnd,
  "||": BinaryOperator.LogOr,
};

/** parse ESIL unary token */
export function parseUnary(token: string): UnaryOperator | undefined {
  return ESIL_TO_UNARY[token];
}
/** parse ESIL binary token */
export function parseBinary(token: string): BinaryOperator | undefined {
  return ESIL_TO_BINARY[token];
}

// -----------------------------------------------------------------------------
//  CALLING CONVENTIONS
// -----------------------------------------------------------------------------
/** A vector of ABI words. Both offset and signed stride are in bytes. */
export interface StackArgumentLayout {
  register: string;
  offset: number;
  stride: number;
  count: number;
}

// -----------------------------------------------------------------------------
//  TYPES AND SIGNATURES
// -----------------------------------------------------------------------------
/** Type facts shared by lifted values and source-level descriptors. */
export interface TypeMetadata {
  name: string;
  size?: BitSize;
  signed?: boolean;
  isPointer?: boolean;
  isArray?: boolean;
  underlyingType?: TypeInfo;
  conflictingPointerTypes?: boolean;
}

/** Function signature type */
export interface FunctionParameter {
  name: string;
  type: TypeMetadata;
  /** Register/stack location that carries the parameter at function entry. */
  storage?: VariableReference;
  /** ABI-width display fallback; semantic use may refine this type. */
  weakType?: boolean;
  /** Source argument label (Swift `minute:`); absent means unlabeled. */
  label?: string;
}

export interface FunctionType extends TypeMetadata {
  returnType: TypeMetadata;
  returnTypeSource?: "default" | "r2" | "swift-mangled";
  returnRegisterWriteWidth?: number;
  /** Register holding the caller's result buffer for a lifted return. */
  indirectResultStorage?: string;
  /** Source results occupying independently assigned ABI values. */
  returnTypes?: TypeMetadata[];
  parameters: FunctionParameter[];
  /** Type parameters of a recovered generic Swift function. */
  swiftTypeParameters?: readonly string[];
  swiftThrows?: true | string;
  /** Swift `static`/`class` member: no instance receiver. */
  isStaticMember?: boolean;
  /** Nominal type that declares the function (`Digues.NightRule`). */
  memberOf?: string;
}

// -----------------------------------------------------------------------------
//  END OF IRTypes.ts
// -----------------------------------------------------------------------------
