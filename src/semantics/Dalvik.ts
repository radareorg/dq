// Dalvik bytecode semantics.
//
// radare2 decodes DEX instructions and provides ESIL for most of them, but
// several Dalvik facts have no machine-level spelling: object allocation,
// string and class constants, `instance-of`, field access by descriptor, and
// 64-bit values split across register pairs. This module parses the decoded
// instruction text into a typed description, rebuilds clean IR for the cases
// where ESIL misleads dataflow, and lowers the resulting opaque values into
// the language-neutral AST used by the Java and Kotlin renderers.

import {
  AddrRange,
  ArrayAccessExpr,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  MemberAccessExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRRegister,
  OpaqueValueExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { javaSourceType } from "./JavaTypes.ts";

export type DalvikRegister = string;

export interface DalvikFieldRef {
  owner: string;
  name: string;
  descriptor: string;
}

export type DalvikOp =
  | { kind: "const-wide"; dst: string; value: bigint }
  | { kind: "const"; dst: string; value: number }
  | {
    kind: "binary";
    dst: string;
    left: string;
    right: string | number;
    op: BinaryOperator;
    width: 32 | 64;
    floating: boolean;
  }
  | {
    kind: "unary";
    dst: string;
    src: string;
    op: UnaryOperator;
    width: 32 | 64;
  }
  | { kind: "convert"; dst: string; src: string; from: string; to: string }
  | {
    kind: "cmp";
    dst: string;
    left: string;
    right: string;
    type: "long" | "float" | "double";
    bias: -1 | 1;
  }
  | { kind: "move"; dst: string; src: string; wide: boolean }
  | { kind: "move-result"; dst: string; wide: boolean; object: boolean }
  | { kind: "new-instance"; dst: string; type: string }
  | { kind: "new-array"; dst: string; size: string; type: string }
  | { kind: "filled-new-array"; regs: string[]; type: string }
  | { kind: "fill-array-data"; array: string; payload: number }
  | { kind: "const-string"; dst: string; ptr?: number }
  | { kind: "const-class"; dst: string; type: string }
  | { kind: "instance-of"; dst: string; src: string; type: string }
  | { kind: "check-cast"; reg: string; type: string }
  | { kind: "array-length"; dst: string; array: string }
  | {
    kind: "aget" | "aput";
    value: string;
    array: string;
    index: string;
    element?: string;
  }
  | {
    kind: "iget" | "iput";
    value: string;
    object: string;
    field: DalvikFieldRef;
  }
  | { kind: "sget" | "sput"; value: string; field: DalvikFieldRef }
  | { kind: "return"; value?: string; wide: boolean }
  | { kind: "throw"; value: string }
  | { kind: "move-exception"; dst: string }
  | { kind: "monitor"; enter: boolean; reg: string }
  | { kind: "invoke"; flavour: string; regs: string[]; method: string }
  | { kind: "switch"; reg: string; table: number; packed: boolean }
  | { kind: "nop" };

const REGISTER = /^[vp]\d+$/i;

const BINARY_OPS: Readonly<Record<string, BinaryOperator>> = {
  add: BinaryOperator.Add,
  sub: BinaryOperator.Sub,
  mul: BinaryOperator.Mul,
  div: BinaryOperator.Div,
  rem: BinaryOperator.Mod,
  and: BinaryOperator.And,
  or: BinaryOperator.Or,
  xor: BinaryOperator.Xor,
  shl: BinaryOperator.Shl,
  shr: BinaryOperator.Sar,
  ushr: BinaryOperator.Shr,
};

const WIDE_TYPES = new Set(["long", "double"]);
const FLOAT_TYPES = new Set(["float", "double"]);

/** Strip the trailing `; 0x2a` comment radare2 appends to invoke text. */
function stripComment(text: string): string {
  return text.replace(/\s+;\s+.*$/, "").trim();
}

/** Split operands on commas that are outside `{...}` register lists. */
function splitOperands(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function parseRegisterList(text: string): string[] | undefined {
  const match = text.match(/^\{([^}]*)\}$/);
  if (!match) return undefined;
  const body = match[1].trim();
  if (!body) return [];
  const range = body.match(/^([vp])(\d+)\s*\.\.\s*\1(\d+)$/i);
  if (range) {
    const start = Number(range[2]);
    const end = Number(range[3]);
    if (end < start || end - start > 255) return undefined;
    return Array.from(
      { length: end - start + 1 },
      (_, index) => `${range[1]}${start + index}`,
    );
  }
  const registers = body.split(",").map((value) => value.trim());
  return registers.every((value) => REGISTER.test(value))
    ? registers
    : undefined;
}

function parseNumber(text: string): number | undefined {
  const trimmed = text.trim();
  if (/^-?0x[0-9a-f]+$/i.test(trimmed)) {
    const negative = trimmed.startsWith("-");
    const value = parseInt(trimmed.replace(/^-/, ""), 16);
    return negative ? -value : value;
  }
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return undefined;
}

/**
 * radare2 prints sign-extended 32-bit literals as unsigned hex
 * (`add-int/lit8 v1, v1, 0xffffffff`); Dalvik int literals are signed.
 */
function parseInt32(text: string): number | undefined {
  const value = parseNumber(text);
  if (value === undefined) return undefined;
  return value > 0x7fffffff && value <= 0xffffffff ? value - 0x100000000 : value;
}

function parseBigInt(text: string): bigint | undefined {
  const trimmed = text.trim();
  if (/^-?0x[0-9a-f]+$/i.test(trimmed)) {
    const negative = trimmed.startsWith("-");
    const value = BigInt(trimmed.replace(/^-/, ""));
    return negative ? -value : value;
  }
  if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
  return undefined;
}

function parseFieldRef(text: string): DalvikFieldRef | undefined {
  const match = text.match(/^(L[^;]+;)->(\S+)\s+(\S+)$/);
  if (!match) return undefined;
  return { owner: match[1], name: match[2], descriptor: match[3] };
}

/** Parse one line of Dalvik disassembly into a typed description. */
export function parseDalvikOp(disasm: string | undefined): DalvikOp | undefined {
  if (!disasm) return undefined;
  const text = stripComment(disasm);
  const space = text.search(/\s/);
  const mnemonic = (space < 0 ? text : text.slice(0, space)).toLowerCase();
  const operands = space < 0 ? [] : splitOperands(text.slice(space + 1));
  const [a, b, c] = operands;

  if (mnemonic === "nop") return { kind: "nop" };

  if (mnemonic.startsWith("invoke-")) {
    const regs = parseRegisterList(a || "");
    if (!regs || !b) return undefined;
    return {
      kind: "invoke",
      flavour: mnemonic.slice("invoke-".length).replace(/\/range$/, ""),
      regs,
      method: b,
    };
  }

  if (mnemonic === "return-void") return { kind: "return", wide: false };
  if (/^return(?:-object|-wide)?$/.test(mnemonic)) {
    if (!REGISTER.test(a || "")) return undefined;
    return { kind: "return", value: a, wide: mnemonic === "return-wide" };
  }

  if (mnemonic === "throw") {
    return REGISTER.test(a || "") ? { kind: "throw", value: a } : undefined;
  }
  if (mnemonic === "move-exception") {
    return REGISTER.test(a || "") ? { kind: "move-exception", dst: a } : undefined;
  }
  if (mnemonic === "monitor-enter" || mnemonic === "monitor-exit") {
    return REGISTER.test(a || "")
      ? { kind: "monitor", enter: mnemonic === "monitor-enter", reg: a }
      : undefined;
  }

  if (/^move-result(?:-object|-wide)?$/.test(mnemonic)) {
    if (!REGISTER.test(a || "")) return undefined;
    return {
      kind: "move-result",
      dst: a,
      wide: mnemonic === "move-result-wide",
      object: mnemonic === "move-result-object",
    };
  }

  if (/^move(?:-object|-wide)?(?:\/from16|\/16)?$/.test(mnemonic)) {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "")) return undefined;
    return { kind: "move", dst: a, src: b, wide: mnemonic.startsWith("move-wide") };
  }

  if (/^const(?:\/4|\/16|\/high16)?$/.test(mnemonic)) {
    const value = parseInt32(b || "");
    if (!REGISTER.test(a || "") || value === undefined) return undefined;
    return { kind: "const", dst: a, value };
  }

  if (/^const-wide(?:\/16|\/32|\/high16)?$/.test(mnemonic)) {
    // radare2 spells the pair as `v2:v3`; the low register names the value.
    const dst = (a || "").split(":")[0];
    const value = parseBigInt(b || "");
    if (!REGISTER.test(dst) || value === undefined) return undefined;
    return { kind: "const-wide", dst, value };
  }

  if (mnemonic === "const-string" || mnemonic === "const-string/jumbo") {
    if (!REGISTER.test(a || "")) return undefined;
    return { kind: "const-string", dst: a, ptr: parseNumber(b || "") };
  }
  if (mnemonic === "const-class") {
    if (!REGISTER.test(a || "") || !b) return undefined;
    return { kind: "const-class", dst: a, type: b };
  }
  if (mnemonic === "new-instance") {
    if (!REGISTER.test(a || "") || !b) return undefined;
    return { kind: "new-instance", dst: a, type: b };
  }
  if (mnemonic === "new-array") {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "") || !c) {
      return undefined;
    }
    return { kind: "new-array", dst: a, size: b, type: c };
  }
  if (mnemonic === "filled-new-array" || mnemonic === "filled-new-array/range") {
    const regs = parseRegisterList(a || "");
    if (!regs || !b) return undefined;
    return { kind: "filled-new-array", regs, type: b };
  }
  if (mnemonic === "fill-array-data") {
    const payload = parseNumber(b || "");
    if (!REGISTER.test(a || "") || payload === undefined) return undefined;
    return { kind: "fill-array-data", array: a, payload };
  }
  if (mnemonic === "instance-of") {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "") || !c) {
      return undefined;
    }
    return { kind: "instance-of", dst: a, src: b, type: c };
  }
  if (mnemonic === "check-cast") {
    if (!REGISTER.test(a || "") || !b) return undefined;
    return { kind: "check-cast", reg: a, type: b };
  }
  if (mnemonic === "array-length") {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "")) return undefined;
    return { kind: "array-length", dst: a, array: b };
  }
  if (mnemonic === "packed-switch" || mnemonic === "sparse-switch") {
    const table = parseNumber(b || "");
    if (!REGISTER.test(a || "") || table === undefined) return undefined;
    return {
      kind: "switch",
      reg: a,
      table,
      packed: mnemonic === "packed-switch",
    };
  }

  const arrayAccess = mnemonic.match(
    /^(aget|aput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (arrayAccess) {
    if (![a, b, c].every((reg) => REGISTER.test(reg || ""))) return undefined;
    return {
      kind: arrayAccess[1] as "aget" | "aput",
      value: a,
      array: b,
      index: c,
      element: arrayAccess[2],
    };
  }

  const instanceField = mnemonic.match(
    /^(iget|iput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (instanceField) {
    const field = parseFieldRef(c || "");
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "") || !field) {
      return undefined;
    }
    return {
      kind: instanceField[1] as "iget" | "iput",
      value: a,
      object: b,
      field,
    };
  }

  const staticField = mnemonic.match(
    /^(sget|sput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (staticField) {
    const field = parseFieldRef(b || "");
    if (!REGISTER.test(a || "") || !field) return undefined;
    return { kind: staticField[1] as "sget" | "sput", value: a, field };
  }

  const compare = mnemonic.match(/^cmp(l|g)?-(long|float|double)$/);
  if (compare) {
    if (![a, b, c].every((reg) => REGISTER.test(reg || ""))) return undefined;
    return {
      kind: "cmp",
      dst: a,
      left: b,
      right: c,
      type: compare[2] as "long" | "float" | "double",
      bias: compare[1] === "g" ? 1 : -1,
    };
  }

  const convert = mnemonic.match(
    /^(int|long|float|double)-to-(int|long|float|double|byte|char|short)$/,
  );
  if (convert) {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "")) return undefined;
    return { kind: "convert", dst: a, src: b, from: convert[1], to: convert[2] };
  }

  const unary = mnemonic.match(/^(neg|not)-(int|long|float|double)$/);
  if (unary) {
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "")) return undefined;
    return {
      kind: "unary",
      dst: a,
      src: b,
      op: unary[1] === "neg" ? UnaryOperator.Neg : UnaryOperator.BitwiseNot,
      width: WIDE_TYPES.has(unary[2]) ? 64 : 32,
    };
  }

  const reverseSub = mnemonic.match(/^rsub-int(?:\/lit8)?$/);
  if (reverseSub) {
    const literal = parseInt32(c || "");
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "") || literal === undefined) {
      return undefined;
    }
    // rsub computes literal - vB; there is no register on the left, so the
    // literal is carried as a synthetic left operand name.
    return {
      kind: "binary",
      dst: a,
      left: `#${literal}`,
      right: b,
      op: BinaryOperator.Sub,
      width: 32,
      floating: false,
    };
  }

  const binary = mnemonic.match(
    /^(add|sub|mul|div|rem|and|or|xor|shl|shr|ushr)-(int|long|float|double)(\/2addr|\/lit8|\/lit16)?$/,
  );
  if (binary) {
    const op = BINARY_OPS[binary[1]];
    const width: 32 | 64 = WIDE_TYPES.has(binary[2]) ? 64 : 32;
    const floating = FLOAT_TYPES.has(binary[2]);
    if (!REGISTER.test(a || "") || !REGISTER.test(b || "")) return undefined;
    if (binary[3] === "/2addr") {
      return { kind: "binary", dst: a, left: a, right: b, op, width, floating };
    }
    if (binary[3]) {
      const literal = parseInt32(c || "");
      if (literal === undefined) return undefined;
      return { kind: "binary", dst: a, left: b, right: literal, op, width, floating };
    }
    if (!REGISTER.test(c || "")) return undefined;
    return { kind: "binary", dst: a, left: b, right: c, op, width, floating };
  }

  return undefined;
}

// -----------------------------------------------------------------------------
//  Types
// -----------------------------------------------------------------------------

/** TypeInfo for a JVM descriptor (`I`, `J`, `Ljava/lang/String;`, `[I`). */
export function dalvikTypeInfo(descriptor: string): TypeInfo {
  const name = javaSourceType(descriptor);
  const base = descriptor.replace(/^\[+/, "");
  const bits = base === "J" || base === "D" ? 64 : base === "V" ? 0 : 32;
  const reference = descriptor.startsWith("L") || descriptor.startsWith("[");
  return new TypeInfo(name, bits, reference, descriptor.startsWith("["));
}

function primitiveDescriptor(type: string): string {
  switch (type) {
    case "int":
      return "I";
    case "long":
      return "J";
    case "float":
      return "F";
    case "double":
      return "D";
    case "byte":
      return "B";
    case "char":
      return "C";
    case "short":
      return "S";
    case "boolean":
      return "Z";
    default:
      return "I";
  }
}

/** Descriptor of the value produced by an op, where the op fixes it. */
export function dalvikResultDescriptor(op: DalvikOp): string | undefined {
  switch (op.kind) {
    case "const-string":
      return "Ljava/lang/String;";
    case "const-class":
      return "Ljava/lang/Class;";
    case "instance-of":
      return "Z";
    case "array-length":
    case "cmp":
      return "I";
    case "new-instance":
    case "new-array":
    case "filled-new-array":
    case "check-cast":
      return op.type;
    case "iget":
    case "iput":
    case "sget":
    case "sput":
      return op.field.descriptor;
    case "convert":
      return primitiveDescriptor(op.to);
    case "binary":
      if (op.floating) return op.width === 64 ? "D" : "F";
      return op.width === 64 ? "J" : "I";
    case "aget":
    case "aput":
      switch (op.element) {
        case "wide":
          return "J";
        case "object":
          return "Ljava/lang/Object;";
        case "boolean":
          return "Z";
        case "byte":
          return "B";
        case "char":
          return "C";
        case "short":
          return "S";
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

// -----------------------------------------------------------------------------
//  IR reconstruction
// -----------------------------------------------------------------------------

function reg(name: string, width: 32 | 64 = 32, type?: TypeInfo): RegisterExpression {
  return new RegisterExpression(new IRRegister(name, width, type));
}

function constant(value: number | bigint, width: 32 | 64 = 32): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, width));
}

function opaque(
  tag: string,
  descriptor: string,
  operands: string[] = [],
  payload?: number,
): OpaqueValueExpression {
  return new OpaqueValueExpression(
    tag,
    descriptor,
    operands.map((name) => reg(name)),
    payload,
  );
}

export type DalvikScalarType = "int" | "long" | "float" | "double";

function wideDescriptorType(descriptor: string): DalvikScalarType | undefined {
  switch (descriptor) {
    case "J":
      return "long";
    case "D":
      return "double";
    case "F":
      return "float";
    case "I":
    case "S":
    case "B":
    case "C":
    case "Z":
      return "int";
    default:
      return undefined;
  }
}

/** Parameter descriptor occupying `register` in an invoke's register list. */
function invokeParameterDescriptor(
  op: Extract<DalvikOp, { kind: "invoke" }>,
  register: string,
): string | undefined {
  const open = op.method.indexOf("(");
  const close = op.method.indexOf(")", open + 1);
  if (open < 0 || close < 0) return undefined;
  const params = parseDescriptorListLoose(op.method.slice(open + 1, close));
  if (!params) return undefined;
  let slot = op.flavour === "static" ? 0 : 1;
  for (const descriptor of params) {
    const width = descriptor === "J" || descriptor === "D" ? 2 : 1;
    if (op.regs[slot] === register) return descriptor;
    if (width === 2 && op.regs[slot + 1] === register) return descriptor;
    slot += width;
  }
  return undefined;
}

function parseDescriptorListLoose(text: string): string[] | undefined {
  const out: string[] = [];
  let index = 0;
  while (index < text.length) {
    let end = index;
    while (text[end] === "[") end++;
    if (text[end] === "L") {
      const semicolon = text.indexOf(";", end);
      if (semicolon < 0) return undefined;
      end = semicolon;
    }
    out.push(text.slice(index, end + 1));
    index = end + 1;
  }
  return out;
}

/**
 * Scalar type of a constant register from its first use in the same basic
 * block: the bit pattern of `const-wide v0, 0x4009...` only means 3.14 when
 * a double instruction, D-typed parameter, field or return consumes it.
 */
export function inferDalvikConstantType(
  register: string,
  following: DalvikOp[],
  returnDescriptor?: string,
): DalvikScalarType | undefined {
  const aliases = new Set([register]);
  const holds = (name: string): boolean => aliases.has(name);
  for (const op of following) {
    switch (op.kind) {
      case "binary":
        if (holds(op.left) || (typeof op.right === "string" && holds(op.right))) {
          if (op.floating) return op.width === 64 ? "double" : "float";
          return op.width === 64 ? "long" : "int";
        }
        if (holds(op.dst)) return undefined;
        break;
      case "unary":
        if (holds(op.src)) return op.width === 64 ? "long" : "int";
        if (holds(op.dst)) return undefined;
        break;
      case "convert":
        if (holds(op.src)) return op.from as DalvikScalarType;
        if (holds(op.dst)) return undefined;
        break;
      case "cmp":
        if (holds(op.left) || holds(op.right)) return op.type;
        if (holds(op.dst)) return undefined;
        break;
      case "move":
        if (holds(op.src)) aliases.add(op.dst);
        else if (holds(op.dst)) aliases.delete(op.dst);
        break;
      case "invoke": {
        for (const name of aliases) {
          const descriptor = invokeParameterDescriptor(op, name);
          const type = descriptor ? wideDescriptorType(descriptor) : undefined;
          if (type) return type;
        }
        break;
      }
      case "iput":
      case "sput":
        if (holds(op.value)) return wideDescriptorType(op.field.descriptor);
        break;
      case "iget":
      case "sget":
      case "aget":
        if (holds(op.value)) return undefined;
        break;
      case "aput":
        if (holds(op.value)) {
          return op.element === "wide" ? undefined : op.element ? "int" : undefined;
        }
        break;
      case "return":
        if (op.value && holds(op.value) && returnDescriptor) {
          return wideDescriptorType(returnDescriptor);
        }
        break;
      case "const":
      case "const-wide":
      case "const-string":
      case "const-class":
      case "new-instance":
      case "new-array":
      case "instance-of":
      case "array-length":
      case "move-result":
      case "move-exception":
        if (holds(op.dst)) return undefined;
        break;
      case "filled-new-array":
        if (op.regs.some(holds)) return "int";
        break;
      case "switch":
      case "throw":
      case "monitor":
      case "check-cast":
      case "fill-array-data":
      case "nop":
        break;
    }
  }
  return undefined;
}

function decodeDouble(bits: bigint): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(64, bits));
  return view.getFloat64(0);
}

function decodeFloat(bits: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits >>> 0);
  return view.getFloat32(0);
}

/**
 * Replacement IR for Dalvik instructions whose ESIL misleads dataflow. Wide
 * values live in the low register of their pair; reference producers become
 * opaque values; stores become opaque effects with their inputs as operands.
 * `undefined` keeps radare2's ESIL, which is accurate for the remaining ops.
 * `constantType` is the inferred scalar type of a constant's register.
 */
export function liftDalvikOp(
  op: DalvikOp,
  resultRegister = "result",
  constantType?: DalvikScalarType,
): IRExpression | undefined {
  switch (op.kind) {
    case "const": {
      if (constantType !== "float") return undefined;
      const type = new TypeInfo("float", 32, false);
      return new AssignExpression(
        reg(op.dst, 32, type),
        new ConstantExpression(new IRConstant(decodeFloat(op.value), 32, type)),
      );
    }
    case "const-wide": {
      if (constantType === "double") {
        const type = new TypeInfo("double", 64, false);
        return new AssignExpression(
          reg(op.dst, 64, type),
          new ConstantExpression(
            new IRConstant(decodeDouble(op.value), 64, type),
          ),
        );
      }
      const type = new TypeInfo("long", 64, false);
      const value = BigInt.asIntN(64, op.value);
      const narrow = value >= BigInt(Number.MIN_SAFE_INTEGER) &&
        value <= BigInt(Number.MAX_SAFE_INTEGER);
      return new AssignExpression(
        reg(op.dst, 64, type),
        new ConstantExpression(
          new IRConstant(narrow ? Number(value) : value, 64, type),
        ),
      );
    }
    case "binary": {
      const type = op.floating
        ? new TypeInfo(op.width === 64 ? "double" : "float", op.width, false)
        : undefined;
      const left = op.left.startsWith("#")
        ? constant(Number(op.left.slice(1)), op.width)
        : reg(op.left, op.width, type);
      const right = typeof op.right === "number"
        ? constant(op.right, op.width)
        : reg(op.right, op.width, type);
      return new AssignExpression(
        reg(op.dst, op.width, type),
        new BinaryOpExpression(op.op, left, right),
      );
    }
    case "unary":
      return new AssignExpression(
        reg(op.dst, op.width),
        new UnaryOpExpression(op.op, reg(op.src, op.width)),
      );
    case "convert": {
      const width: 32 | 64 = WIDE_TYPES.has(op.to) ? 64 : 32;
      return new AssignExpression(
        reg(op.dst, width, dalvikTypeInfo(primitiveDescriptor(op.to))),
        opaque("convert", op.to, [op.src]),
      );
    }
    case "cmp":
      return new AssignExpression(
        reg(op.dst),
        opaque(
          "cmp",
          `${op.type}:${op.bias > 0 ? "g" : "l"}`,
          [op.left, op.right],
        ),
      );
    case "move":
      return op.wide
        ? new AssignExpression(reg(op.dst, 64), reg(op.src, 64))
        : undefined;
    case "move-result":
      return op.wide
        ? new AssignExpression(reg(op.dst, 64), reg(resultRegister, 64))
        : undefined;
    case "new-instance":
      return new AssignExpression(reg(op.dst), opaque("new-instance", op.type));
    case "new-array":
      return new AssignExpression(
        reg(op.dst),
        opaque("new-array", op.type, [op.size]),
      );
    case "filled-new-array":
      return new AssignExpression(
        reg(resultRegister),
        opaque("filled-new-array", op.type, op.regs),
      );
    case "fill-array-data":
      return new AssignExpression(
        reg(op.array),
        opaque("fill-array-data", "", [op.array], op.payload),
      );
    case "const-string":
      return new AssignExpression(
        reg(op.dst),
        opaque("const-string", "", [], op.ptr),
      );
    case "const-class":
      return new AssignExpression(reg(op.dst), opaque("const-class", op.type));
    case "instance-of":
      return new AssignExpression(
        reg(op.dst),
        opaque("instance-of", op.type, [op.src]),
      );
    case "array-length":
      return new AssignExpression(
        reg(op.dst),
        opaque("array-length", "", [op.array]),
      );
    case "aget":
      return new AssignExpression(
        reg(op.value, op.element === "wide" ? 64 : 32),
        opaque("aget", op.element || "", [op.array, op.index]),
      );
    case "aput":
      return opaque("aput", op.element || "", [op.value, op.array, op.index]);
    case "iget":
      return new AssignExpression(
        reg(op.value, op.field.descriptor === "J" || op.field.descriptor === "D" ? 64 : 32),
        opaque("iget", fieldKey(op.field), [op.object]),
      );
    case "iput":
      return opaque("iput", fieldKey(op.field), [op.value, op.object]);
    case "sget":
      return new AssignExpression(
        reg(op.value, op.field.descriptor === "J" || op.field.descriptor === "D" ? 64 : 32),
        opaque("sget", fieldKey(op.field)),
      );
    case "sput":
      return opaque("sput", fieldKey(op.field), [op.value]);
    case "check-cast":
      // The verifier-level cast keeps the register; only its type changes.
      return new AssignExpression(
        reg(op.reg, 32, dalvikTypeInfo(op.type)),
        opaque("check-cast", op.type, [op.reg]),
      );
    default:
      return undefined;
  }
}

export function fieldKey(field: DalvikFieldRef): string {
  return `${field.owner}->${field.name}:${field.descriptor}`;
}

export function parseFieldKey(key: string): DalvikFieldRef | undefined {
  const match = key.match(/^(L[^;]+;)->([^:]+):(.+)$/);
  return match
    ? { owner: match[1], name: match[2], descriptor: match[3] }
    : undefined;
}

// -----------------------------------------------------------------------------
//  AST lowering
// -----------------------------------------------------------------------------

export interface DalvikAstContext {
  range: AddrRange;
  mapOperand: (operand: IRExpression) => ExprNode;
  stringAt: (ptr: number) => string | undefined;
  /** Bytes at an address, for `fill-array-data` payload tables. */
  readBytes?: (addr: number, length: number) => number[] | undefined;
  /** Element descriptor of the array register a `fill-array-data` fills. */
  arrayTypeOf?: (register: string) => string | undefined;
}

function annotate<T extends ExprNode>(node: T, descriptor: string): T {
  node.typeInfo = dalvikTypeInfo(descriptor);
  (node as any).javaType = node.typeInfo.name;
  return node;
}

/** Decode a `fill-array-data` payload: ident, width, size, little-endian data. */
export function decodeFillArrayData(
  bytes: number[],
  descriptor?: string,
): Array<number | bigint> | undefined {
  if (bytes.length < 8) return undefined;
  const ident = bytes[0] | (bytes[1] << 8);
  if (ident !== 0x0300) return undefined;
  const width = bytes[2] | (bytes[3] << 8);
  const size = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) |
    (bytes[7] << 24)) >>> 0;
  if (width <= 0 || width > 8 || bytes.length < 8 + size * width) {
    return undefined;
  }
  const element = (descriptor || "").replace(/^\[/, "");
  const signed = element !== "C" && element !== "Z";
  const values: Array<number | bigint> = [];
  for (let index = 0; index < size; index++) {
    let value = 0n;
    for (let byte = width - 1; byte >= 0; byte--) {
      value = (value << 8n) | BigInt(bytes[8 + index * width + byte]);
    }
    if (signed && width < 8 && value >= 1n << BigInt(width * 8 - 1)) {
      value -= 1n << BigInt(width * 8);
    } else if (signed && width === 8 && value >= 1n << 63n) {
      value -= 1n << 64n;
    }
    if (element === "F" && width === 4) {
      const view = new DataView(new ArrayBuffer(4));
      view.setUint32(0, Number(value & 0xffffffffn));
      values.push(view.getFloat32(0));
    } else if (element === "D" && width === 8) {
      const view = new DataView(new ArrayBuffer(8));
      view.setBigUint64(0, value & 0xffffffffffffffffn);
      values.push(view.getFloat64(0));
    } else {
      values.push(width === 8 ? value : Number(value));
    }
  }
  return values;
}

/** Read and decode the payload table a `fill-array-data` points at. */
export function readFillArrayData(
  payload: number,
  descriptor: string | undefined,
  readBytes?: (addr: number, length: number) => number[] | undefined,
): Array<number | bigint> | undefined {
  const header = readBytes?.(payload, 8);
  if (!header || header.length < 8) return undefined;
  const width = header[2] | (header[3] << 8);
  const size = (header[4] | (header[5] << 8) | (header[6] << 16) |
    (header[7] << 24)) >>> 0;
  if (width <= 0 || width > 8 || size > 4096) return undefined;
  const full = readBytes?.(payload, 8 + width * size);
  return full ? decodeFillArrayData(full, descriptor) : undefined;
}

/** Lower one opaque Dalvik value into the language-neutral AST. */
export function dalvikOpaqueToAst(
  expr: OpaqueValueExpression,
  ctx: DalvikAstContext,
): ExprNode {
  const { range } = ctx;
  const operand = (index: number): ExprNode =>
    ctx.mapOperand(expr.operands[index]);
  switch (expr.tag) {
    case "new-instance": {
      const allocation = new CallExpr(range, "__new_instance", []);
      allocation.allocationType = expr.descriptor;
      return annotate(allocation, expr.descriptor);
    }
    case "new-array": {
      const allocation = new CallExpr(range, "__new_array", [operand(0)]);
      allocation.allocationType = expr.descriptor;
      return annotate(allocation, expr.descriptor);
    }
    case "filled-new-array": {
      const literal = new CallExpr(
        range,
        "__array_literal",
        expr.operands.map((_, index) => operand(index)),
      );
      literal.allocationType = expr.descriptor;
      (literal as any).arrayLiteral = true;
      return annotate(literal, expr.descriptor);
    }
    case "fill-array-data": {
      const register = expr.operands[0] instanceof RegisterExpression
        ? expr.operands[0].register.name
        : undefined;
      const descriptor = register ? ctx.arrayTypeOf?.(register) : undefined;
      const values = expr.payload !== undefined
        ? readFillArrayData(expr.payload, descriptor, ctx.readBytes)
        : undefined;
      if (!values) {
        const call = new CallExpr(range, "__fill_array_data", [operand(0)]);
        return descriptor ? annotate(call, descriptor) : call;
      }
      const arrayDescriptor = descriptor || "[I";
      const elementDescriptor = arrayDescriptor.replace(/^\[/, "");
      const literal = new CallExpr(
        range,
        "__array_literal",
        values.map((value) =>
          annotate(new ConstExpr(range, value as any), elementDescriptor)
        ),
      );
      literal.allocationType = arrayDescriptor;
      (literal as any).arrayLiteral = true;
      return annotate(literal, arrayDescriptor);
    }
    case "const-string": {
      const value = expr.payload !== undefined
        ? ctx.stringAt(expr.payload)
        : undefined;
      if (value === undefined) {
        const unresolved = new CallExpr(range, "__const_string", [
          new ConstExpr(range, expr.payload ?? 0),
        ]);
        return annotate(unresolved, "Ljava/lang/String;");
      }
      return annotate(new ConstExpr(range, value), "Ljava/lang/String;");
    }
    case "const-class": {
      const literal = new ConstExpr(range, javaSourceType(expr.descriptor));
      literal.literalKind = "class";
      return annotate(literal, "Ljava/lang/Class;");
    }
    case "instance-of": {
      const type = new VarRefExpr(range, javaSourceType(expr.descriptor));
      (type as any).typeName = expr.descriptor;
      const test = new BinaryExpr(
        range,
        BinaryOperator.InstanceOf,
        operand(0),
        type,
      );
      return annotate(test, "Z");
    }
    case "check-cast": {
      const cast = new CastExpr(
        range,
        { name: javaSourceType(expr.descriptor) } as any,
        operand(0),
      );
      return annotate(cast, expr.descriptor);
    }
    case "convert": {
      const cast = new CastExpr(range, { name: expr.descriptor } as any, operand(0));
      return annotate(cast, primitiveDescriptor(expr.descriptor));
    }
    case "cmp": {
      const [type] = expr.descriptor.split(":");
      const call = new CallExpr(range, "__compare", [operand(0), operand(1)]);
      (call as any).compareType = type;
      return annotate(call, "I");
    }
    case "array-length":
      return annotate(
        new MemberAccessExpr(range, operand(0), "length"),
        "I",
      );
    case "aget": {
      const access = new ArrayAccessExpr(range, operand(0), operand(1));
      const descriptor = elementDescriptor(expr.descriptor);
      return descriptor ? annotate(access, descriptor) : access;
    }
    case "iget": {
      const field = parseFieldKey(expr.descriptor);
      if (!field) return new CallExpr(range, "__iget", [operand(0)]);
      const access = new MemberAccessExpr(range, operand(0), field.name);
      return annotate(access, field.descriptor);
    }
    case "sget": {
      const field = parseFieldKey(expr.descriptor);
      if (!field) return new CallExpr(range, "__sget", []);
      const owner = new VarRefExpr(range, javaSourceType(field.owner));
      (owner as any).staticOwner = field.owner;
      const access = new MemberAccessExpr(range, owner, field.name);
      (access as any).staticField = true;
      return annotate(access, field.descriptor);
    }
    default:
      return new CallExpr(
        range,
        `__dalvik_${expr.tag}`,
        expr.operands.map((_, index) => operand(index)),
      );
  }
}

function elementDescriptor(element: string): string | undefined {
  switch (element) {
    case "wide":
      return "J";
    case "object":
      return "Ljava/lang/Object;";
    case "boolean":
      return "Z";
    case "byte":
      return "B";
    case "char":
      return "C";
    case "short":
      return "S";
    default:
      return undefined;
  }
}

/** Assignment target for an opaque Dalvik store (`aput`, `iput`, `sput`). */
export function dalvikStoreTarget(
  expr: OpaqueValueExpression,
  ctx: DalvikAstContext,
): { target: ExprNode; value: ExprNode; descriptor?: string } | undefined {
  const { range } = ctx;
  const operand = (index: number): ExprNode =>
    ctx.mapOperand(expr.operands[index]);
  switch (expr.tag) {
    case "aput": {
      const target = new ArrayAccessExpr(range, operand(1), operand(2));
      const descriptor = elementDescriptor(expr.descriptor);
      if (descriptor) annotate(target, descriptor);
      return { target, value: operand(0), descriptor };
    }
    case "iput": {
      const field = parseFieldKey(expr.descriptor);
      if (!field) return undefined;
      const target = new MemberAccessExpr(range, operand(1), field.name);
      annotate(target, field.descriptor);
      return { target, value: operand(0), descriptor: field.descriptor };
    }
    case "sput": {
      const field = parseFieldKey(expr.descriptor);
      if (!field) return undefined;
      const owner = new VarRefExpr(range, javaSourceType(field.owner));
      (owner as any).staticOwner = field.owner;
      const target = new MemberAccessExpr(range, owner, field.name);
      (target as any).staticField = true;
      annotate(target, field.descriptor);
      return { target, value: operand(0), descriptor: field.descriptor };
    }
    default:
      return undefined;
  }
}

/** Register a Dalvik store reads as its stored value, for typing. */
export function isDalvikStore(expr: IRExpression): expr is OpaqueValueExpression {
  return expr instanceof OpaqueValueExpression &&
    (expr.tag === "aput" || expr.tag === "iput" || expr.tag === "sput");
}
