import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { splitTopLevel } from "../utils/DelimitedText.ts";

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

function areRegisters(...registers: string[]): boolean {
  return registers.every((register) => REGISTER.test(register));
}

export function parseRegisterList(text: string): string[] | undefined {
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
  return areRegisters(...registers) ? registers : undefined;
}

function parseNumber(text: string): number | undefined {
  const trimmed = text.trim();
  if (/^-?0x[0-9a-f]+$/i.test(trimmed)) {
    const negative = trimmed.startsWith("-");
    const value = parseInt(trimmed.replace(/^-/, ""), 16);
    return negative ? -value : value;
  }
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : undefined;
}

// Dalvik int literals are signed even when r2 prints sign-extended hex.
function parseInt32(text: string): number | undefined {
  const value = parseNumber(text);
  if (value === undefined) return undefined;
  return value > 0x7fffffff && value <= 0xffffffff
    ? value - 0x100000000
    : value;
}

function parseBigInt(text: string): bigint | undefined {
  const trimmed = text.trim();
  if (/^-?0x[0-9a-f]+$/i.test(trimmed)) {
    const negative = trimmed.startsWith("-");
    const value = BigInt(trimmed.replace(/^-/, ""));
    return negative ? -value : value;
  }
  return /^-?\d+$/.test(trimmed) ? BigInt(trimmed) : undefined;
}

function parseFieldRef(text: string): DalvikFieldRef | undefined {
  const match = text.match(/^(L[^;]+;)->(\S+)\s+(\S+)$/);
  return match
    ? { owner: match[1], name: match[2], descriptor: match[3] }
    : undefined;
}

/** Parse one line of Dalvik disassembly into a typed description. */
export function parseDalvikOp(
  disasm: string | undefined,
): DalvikOp | undefined {
  if (!disasm) return undefined;
  const text = disasm.replace(/\s+;\s+.*$/, "").trim();
  const space = text.search(/\s/);
  const mnemonic = (space < 0 ? text : text.slice(0, space)).toLowerCase();
  const operands = space < 0 ? [] : splitTopLevel(text.slice(space + 1));
  const [a = "", b = "", c = ""] = operands;

  if (mnemonic === "nop") return { kind: "nop" };
  if (mnemonic.startsWith("invoke-")) {
    const regs = parseRegisterList(a);
    return regs && b
      ? {
        kind: "invoke",
        flavour: mnemonic.slice(7).replace(/\/range$/, ""),
        regs,
        method: b,
      }
      : undefined;
  }
  if (mnemonic === "return-void") return { kind: "return", wide: false };
  if (/^return(?:-object|-wide)?$/.test(mnemonic)) {
    return areRegisters(a)
      ? { kind: "return", value: a, wide: mnemonic === "return-wide" }
      : undefined;
  }
  if (mnemonic === "throw") {
    return areRegisters(a) ? { kind: "throw", value: a } : undefined;
  }
  if (mnemonic === "move-exception") {
    return areRegisters(a) ? { kind: "move-exception", dst: a } : undefined;
  }
  if (mnemonic === "monitor-enter" || mnemonic === "monitor-exit") {
    return areRegisters(a)
      ? { kind: "monitor", enter: mnemonic === "monitor-enter", reg: a }
      : undefined;
  }
  if (/^move-result(?:-object|-wide)?$/.test(mnemonic)) {
    return areRegisters(a)
      ? {
        kind: "move-result",
        dst: a,
        wide: mnemonic === "move-result-wide",
        object: mnemonic === "move-result-object",
      }
      : undefined;
  }
  if (/^move(?:-object|-wide)?(?:\/from16|\/16)?$/.test(mnemonic)) {
    return areRegisters(a, b)
      ? { kind: "move", dst: a, src: b, wide: mnemonic.startsWith("move-wide") }
      : undefined;
  }
  if (/^const(?:\/4|\/16|\/high16)?$/.test(mnemonic)) {
    const value = parseInt32(b);
    return areRegisters(a) && value !== undefined
      ? { kind: "const", dst: a, value }
      : undefined;
  }
  if (/^const-wide(?:\/16|\/32|\/high16)?$/.test(mnemonic)) {
    const dst = a.split(":")[0];
    const value = parseBigInt(b);
    return areRegisters(dst) && value !== undefined
      ? { kind: "const-wide", dst, value }
      : undefined;
  }
  if (mnemonic === "const-string" || mnemonic === "const-string/jumbo") {
    return areRegisters(a)
      ? { kind: "const-string", dst: a, ptr: parseNumber(b) }
      : undefined;
  }
  if (mnemonic === "const-class" || mnemonic === "new-instance") {
    if (!areRegisters(a) || !b) return undefined;
    return mnemonic === "const-class"
      ? { kind: "const-class", dst: a, type: b }
      : { kind: "new-instance", dst: a, type: b };
  }
  if (mnemonic === "new-array") {
    return areRegisters(a, b) && c
      ? { kind: "new-array", dst: a, size: b, type: c }
      : undefined;
  }
  if (/^filled-new-array(?:\/range)?$/.test(mnemonic)) {
    const regs = parseRegisterList(a);
    return regs && b ? { kind: "filled-new-array", regs, type: b } : undefined;
  }
  if (mnemonic === "fill-array-data") {
    const payload = parseNumber(b);
    return areRegisters(a) && payload !== undefined
      ? { kind: "fill-array-data", array: a, payload }
      : undefined;
  }
  if (mnemonic === "instance-of") {
    return areRegisters(a, b) && c
      ? { kind: "instance-of", dst: a, src: b, type: c }
      : undefined;
  }
  if (mnemonic === "check-cast") {
    return areRegisters(a) && b
      ? { kind: "check-cast", reg: a, type: b }
      : undefined;
  }
  if (mnemonic === "array-length") {
    return areRegisters(a, b)
      ? { kind: "array-length", dst: a, array: b }
      : undefined;
  }
  if (mnemonic === "packed-switch" || mnemonic === "sparse-switch") {
    const table = parseNumber(b);
    return areRegisters(a) && table !== undefined
      ? { kind: "switch", reg: a, table, packed: mnemonic === "packed-switch" }
      : undefined;
  }

  const arrayAccess = mnemonic.match(
    /^(aget|aput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (arrayAccess) {
    return areRegisters(a, b, c)
      ? {
        kind: arrayAccess[1] as "aget" | "aput",
        value: a,
        array: b,
        index: c,
        element: arrayAccess[2],
      }
      : undefined;
  }

  const instanceField = mnemonic.match(
    /^(iget|iput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (instanceField) {
    const field = parseFieldRef(c);
    return areRegisters(a, b) && field
      ? {
        kind: instanceField[1] as "iget" | "iput",
        value: a,
        object: b,
        field,
      }
      : undefined;
  }

  const staticField = mnemonic.match(
    /^(sget|sput)(?:-(wide|object|boolean|byte|char|short))?$/,
  );
  if (staticField) {
    const field = parseFieldRef(b);
    return areRegisters(a) && field
      ? { kind: staticField[1] as "sget" | "sput", value: a, field }
      : undefined;
  }

  const compare = mnemonic.match(/^cmp(l|g)?-(long|float|double)$/);
  if (compare) {
    return areRegisters(a, b, c)
      ? {
        kind: "cmp",
        dst: a,
        left: b,
        right: c,
        type: compare[2] as "long" | "float" | "double",
        bias: compare[1] === "g" ? 1 : -1,
      }
      : undefined;
  }

  const convert = mnemonic.match(
    /^(int|long|float|double)-to-(int|long|float|double|byte|char|short)$/,
  );
  if (convert) {
    return areRegisters(a, b)
      ? { kind: "convert", dst: a, src: b, from: convert[1], to: convert[2] }
      : undefined;
  }

  const unary = mnemonic.match(/^(neg|not)-(int|long|float|double)$/);
  if (unary) {
    return areRegisters(a, b)
      ? {
        kind: "unary",
        dst: a,
        src: b,
        op: unary[1] === "neg" ? UnaryOperator.Neg : UnaryOperator.BitwiseNot,
        width: WIDE_TYPES.has(unary[2]) ? 64 : 32,
      }
      : undefined;
  }

  if (/^rsub-int(?:\/lit8)?$/.test(mnemonic)) {
    const literal = parseInt32(c);
    return areRegisters(a, b) && literal !== undefined
      ? {
        kind: "binary",
        dst: a,
        left: `#${literal}`,
        right: b,
        op: BinaryOperator.Sub,
        width: 32,
        floating: false,
      }
      : undefined;
  }

  const binary = mnemonic.match(
    /^(add|sub|mul|div|rem|and|or|xor|shl|shr|ushr)-(int|long|float|double)(\/2addr|\/lit8|\/lit16)?$/,
  );
  if (!binary || !areRegisters(a, b)) return undefined;
  const op = BINARY_OPS[binary[1]];
  const width: 32 | 64 = WIDE_TYPES.has(binary[2]) ? 64 : 32;
  const floating = FLOAT_TYPES.has(binary[2]);
  if (binary[3] === "/2addr") {
    return { kind: "binary", dst: a, left: a, right: b, op, width, floating };
  }
  if (binary[3]) {
    const literal = parseInt32(c);
    return literal === undefined ? undefined : {
      kind: "binary",
      dst: a,
      left: b,
      right: literal,
      op,
      width,
      floating,
    };
  }
  return areRegisters(c)
    ? { kind: "binary", dst: a, left: b, right: c, op, width, floating }
    : undefined;
}
