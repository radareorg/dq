import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { bv, view } from "./Machine.ts";

export interface IntegerWrite {
  destination: number | null;
  value: IRExpression;
}

export const operations = new Map([
  ["+", "bvadd"],
  ["-", "bvsub"],
  ["*", "bvmul"],
  ["&", "bvand"],
  ["|", "bvor"],
  ["^", "bvxor"],
]);

export function literal(n: number | bigint, bits: number) {
  return new ConstantExpression(new IRConstant(n, bits));
}
export function reg(i: number, bits: number, arm = true) {
  return new RegisterExpression(
    new IRRegister(
      arm && i === 31 ? "sp" : (bits === 32 ? "w" : "x") + i,
      bits,
    ),
  );
}
export function binary(
  op: string,
  left: IRExpression,
  right: IRExpression,
  bits: number,
) {
  return new BinaryOpExpression(op, left, right, integerSemantics(bits));
}

// Restrict lowering to exact modular arithmetic. A missing width or
// unrecognized operator cannot silently become an unconstrained symbol.
export function integerTerm(expr: IRExpression, values: string[]): string {
  const bits = expr.integer?.bits;
  if (bits !== 32 && bits !== 64) throw Error("unknown integer width");
  if (expr instanceof ConstantExpression) return bv(expr.constant.value, bits);
  if (expr instanceof RegisterExpression) {
    const name = expr.register.name;
    const i = name === "sp" ? 31 : Number(name.slice(1));
    if (
      (name !== "sp" && !/^[wx]([0-9]|[12][0-9]|3[01])$/.test(name)) ||
      !values[i]
    ) throw Error("unknown integer input");
    return view(values[i], bits);
  }
  if (expr instanceof BinaryOpExpression && !expr.floating) {
    const op = operations.get(expr.op);
    if (
      op && expr.left.integer?.bits === bits &&
      expr.right.integer?.bits === bits
    ) {
      return `(${op} ${integerTerm(expr.left, values)} ${
        integerTerm(expr.right, values)
      })`;
    }
  }
  throw Error("unsupported integer IR");
}

// AArch64 DecodeBitMasks for logical immediates. N:NOT(imms) selects
// the element width. Rotate the run of ones before replicating it.
export function logicalMask(word: number): bigint {
  const bits = word >>> 31 ? 64 : 32;
  const s = (word >>> 10) & 63;
  const selector = ((word >>> 16) & 64) | (~s & 63);
  const width = 1 << (31 - Math.clz32(selector));
  if (width < 2 || width > bits) throw Error("reserved logical element width");
  const ones = (s & (width - 1)) + 1;
  if (ones === width) throw Error("reserved logical mask");
  const rotate = BigInt((word >>> 16) & (width - 1));
  const run = (1n << BigInt(ones)) - 1n;
  const element = BigInt.asUintN(
    width,
    (run >> rotate) | (run << (BigInt(width) - rotate)),
  );
  let mask = element;
  for (let n = width; n < bits; n *= 2) mask |= mask << BigInt(n);
  return mask;
}

export function armArithmetic(word: number): IntegerWrite | undefined {
  const bits = word >>> 31 ? 64 : 32;
  const rd = word & 31, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31;
  const read = (i: number) => i === 31 ? literal(0, bits) : reg(i, bits);
  const destination = rd === 31 ? null : rd;
  if ((word & 0x3f800000) === 0x12800000) {
    const shift = ((word >>> 21) & 3) * 16;
    if (shift >= bits) throw Error("invalid MOVZ or MOVN");
    const imm = BigInt((word >>> 5) & 65535) << BigInt(shift);
    return {
      destination,
      value: literal(
        BigInt.asUintN(bits, word & 0x40000000 ? imm : ~imm),
        bits,
      ),
    };
  }
  if ((word & 0x3f800000) === 0x11000000) {
    const n = ((word >>> 10) & 4095) * (word & 0x400000 ? 4096 : 1);
    return {
      destination: rd,
      value: binary(
        word & 0x40000000 ? "-" : "+",
        reg(rn, bits),
        literal(n, bits),
        bits,
      ),
    };
  }
  if ((word & 0x1f800000) === 0x12000000) {
    const op = ["&", "|", "^"][(word >>> 29) & 3];
    if (!op) return; // ANDS also writes NZCV.
    return {
      destination: rd,
      value: binary(op, read(rn), literal(logicalMask(word), bits), bits),
    };
  }
  if ((word & 0x7f800000) === 0x72800000) {
    const shift = ((word >>> 21) & 3) * 16;
    if (shift >= bits) throw Error("invalid MOVK shift");
    const keep = literal(
      BigInt.asUintN(bits, ~(65535n << BigInt(shift))),
      bits,
    );
    const insert = literal(BigInt((word >>> 5) & 65535) << BigInt(shift), bits);
    return {
      destination,
      value: binary("|", binary("&", read(rd), keep, bits), insert, bits),
    };
  }
  if ((word & 0x7fe0fc00) === 0x0a200000) {
    const inverted = binary(
      "^",
      read(rm),
      literal(BigInt.asUintN(bits, -1n), bits),
      bits,
    );
    return { destination, value: binary("&", read(rn), inverted, bits) };
  }
  let op: string | undefined;
  if ((word & 0x3fe0fc00) === 0x0b000000) op = word & 0x40000000 ? "-" : "+";
  if ((word & 0x1fe0fc00) === 0x0a000000) {
    op = ["&", "|", "^"][(word >>> 29) & 3];
  }
  if (op) return { destination, value: binary(op, read(rn), read(rm), bits) };
}
