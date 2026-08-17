import type { BitSize } from "./IR";
export declare enum Endianness {
  Little = "le",
  Big = "be",
}
export declare enum OperandKind {
  Register = "reg",
  Constant = "const",
  Memory = "mem",
}
export declare enum UnaryOperator {
  Neg = "-",
  BitwiseNot = "~",
  LogicalNot = "!",
}
export declare enum BinaryOperator {
  Add = "+",
  Sub = "-",
  Mul = "*",
  Div = "/",
  Mod = "%",
  And = "&",
  Or = "|",
  Xor = "^",
  Shl = "<<",
  Shr = ">>",
  LogAnd = "&&",
  LogOr = "||",
  Eq = "==",
  Ne = "!=",
  Lt = "<",
  Le = "<=",
  Gt = ">",
  Ge = ">=",
  SDiv = "~/",
  SMod = "~%",
  Sar = "asr",
  RotL = "rol",
  RotR = "ror",
  SignExt = "signext",
}
/** true if op is commutative */
export declare function isCommutative(op: BinaryOperator): boolean;
/** flip relational direction (< -> >, <= -> >=, etc.) */
export declare function flipRelation(op: BinaryOperator): BinaryOperator;
export declare const ESIL_TO_UNARY: Record<string, UnaryOperator>;
export declare const ESIL_TO_BINARY: Record<string, BinaryOperator>;
/** parse ESIL unary token */
export declare function parseUnary(token: string): UnaryOperator | undefined;
/** parse ESIL binary token */
export declare function parseBinary(token: string): BinaryOperator | undefined;
export declare enum MemWidth {
  Byte = 8,
  HWord = 16,
  Word = 32,
  DWord = 64,
  QWord = 128,
}
export declare enum RegisterRole {
  General = "general",
  Argument = "arg",
  ReturnValue = "ret",
  StackPointer = "sp",
  BasePointer = "bp",
  LinkRegister = "lr",
  Flags = "flags",
}
export interface RegisterInfo {
  name: string;
  size: BitSize;
  role: RegisterRole;
  offset: number;
  parent?: string;
  aliases?: string[];
}
export interface CallingConvention {
  name: string;
  retRegs: string[];
  argRegs: string[];
  stackAlignment: number;
  callerSaved: string[];
  calleeSaved: string[];
}
/** Kinds of high-level types in the decompiler */
export declare enum TypeKind {
  Primitive = "Primitive",
  Pointer = "Pointer",
  Array = "Array",
  Struct = "Struct",
  Enum = "Enum",
  Function = "Function",
  Reference = "Reference",
}
/** Base interface for a type descriptor */
export interface TypeDescriptor {
  kind: TypeKind;
  name: string;
}
/** Primitive type (intXX, floatXX, etc.) */
export interface PrimitiveType extends TypeDescriptor {
  kind: TypeKind.Primitive;
  size: BitSize;
  signed: boolean;
}
/** Pointer type */
export interface PointerType extends TypeDescriptor {
  kind: TypeKind.Pointer;
  to: TypeDescriptor;
}
/** Array type */
export interface ArrayType extends TypeDescriptor {
  kind: TypeKind.Array;
  elementType: TypeDescriptor;
  length?: number;
}
/** Struct field descriptor */
export interface StructField {
  name: string;
  type: TypeDescriptor;
  offset: number;
}
/** Struct type */
export interface StructType extends TypeDescriptor {
  kind: TypeKind.Struct;
  fields: StructField[];
}
/** Enum value descriptor */
export interface EnumValue {
  name: string;
  value: number;
}
/** Enum type */
export interface EnumType extends TypeDescriptor {
  kind: TypeKind.Enum;
  underlying: PrimitiveType;
  values: EnumValue[];
}
/** Function signature type */
export interface FunctionType extends TypeDescriptor {
  kind: TypeKind.Function;
  returnType: TypeDescriptor;
  parameters: Array<{
    name: string;
    type: TypeDescriptor;
  }>;
  callConv?: CallingConvention;
}
/** Reference type (alias or &ref) */
export interface ReferenceType extends TypeDescriptor {
  kind: TypeKind.Reference;
  to: TypeDescriptor;
}
