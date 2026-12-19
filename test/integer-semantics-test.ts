import { IRConstant, IRMemoryRef, IRRegister } from "../src/ir/IR.ts";
import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import {
  integerFromBytes,
  integerSemantics,
} from "../src/ir/IntegerSemantics.ts";
import { truncateInteger } from "../src/ast/Integer.ts";
import { BinaryExpr, CastExpr, ConstExpr } from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { EsilParser } from "../src/r2/esil.ts";

function check(
  op: string,
  bits: number,
  signed: boolean,
  left: bigint,
  right: bigint,
  expected: bigint,
  operandBits?: number,
): void {
  const result = foldIntegerBinary(
    op,
    new IRConstant(left, bits),
    new IRConstant(right, bits),
    integerSemantics(bits, signed, operandBits),
  );
  if (!result || BigInt(result.value) !== expected) {
    throw Error(
      `${bits}-bit ${left} ${op} ${right}: ${result?.value}, expected ${expected}`,
    );
  }
}
for (const [bits, offset] of [[12, 0], [16, -1], [16, 1], [8, 0.5]]) {
  const type = integerSemantics(bits);
  try {
    integerFromBytes([1, 2], offset, type, true);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "expected a complete byte range"
    ) continue;
    throw error;
  }
  throw Error(`accepted an invalid ${bits}-bit read at ${offset}`);
}

for (const bits of [8, 16, 32, 64, 128]) {
  const width = BigInt(bits),
    sign = 1n << (width - 1n),
    max = (1n << width) - 1n;
  for (const little of [true, false]) {
    const bytes = new Array(bits / 8).fill(0);
    bytes[little ? bytes.length - 1 : 0] = 0x80;
    const data = [1, ...bytes, 2];
    for (const signed of [true, false]) {
      const type = integerSemantics(bits, signed);
      if (integerFromBytes(data, 1, type, little) !== (signed ? -sign : sign)) {
        throw Error(
          `wrong sign bit for ${bits} bits, little endian = ${little}`,
        );
      }
    }
  }
  check("+", bits, false, max, 1n, 0n);
  check("+", bits, true, sign - 1n, 1n, -sign);
  check("-", bits, false, 0n, 1n, max);
  check("*", bits, false, max, max, 1n);
  check(">>", bits, false, -1n, 1n, max >> 1n);
  check("<<", bits, false, 1n, width, 0n);
  check("<<", bits, false, 1n, max, 0n);
  check("asr", bits, true, sign, width, -1n);
  check("rol", bits, false, 1n, width, 1n);
  check("ror", bits, false, 1n, 1n, sign);
  check("~/", bits, true, -sign, -1n, -sign);
  check("~%", bits, true, -sign, -1n, 0n);
  check("<", bits, false, -1n, 0n, 0n);
  check("<", bits, true, -1n, 0n, 1n);
}
check("asr", 64, true, 0x80000000n, 31n, -1n, 32);
const literalShift =
  new EsilParser(new Map([["pc", 32]])).liftAll("31,0x80000000,ASR").effects[0];
if (literalShift.integer?.operandBits !== 32) {
  throw Error("32-bit ESIL literal shift used 64-bit sign interpretation");
}
const wide = foldIntegerBinary(
  "*",
  new IRConstant(-1n, 64),
  new IRConstant(-1n, 64),
  integerSemantics(128),
);
if (!wide || BigInt(wide.value) !== ((1n << 64n) - 1n) ** 2n) {
  throw Error(
    "a widened multiply sign-extended unsigned 64-bit input patterns",
  );
}
const product = new BinaryExpr(
  [0, 0],
  BinaryOperator.Mul,
  new ConstExpr([0, 0], 1),
  new ConstExpr([0, 0], 2),
);
product.integer = integerSemantics(128);
const low = truncateInteger(product, 64);
if (!(low instanceof CastExpr) || low.integer?.bits !== 64) {
  throw Error("inlining a low multiply result lost the 128-to-64-bit write");
}
const memory = new IRMemoryRef(
  new IRRegister("base", 32),
  12,
  undefined,
  1,
  4,
  undefined,
  "bytes",
);
if (memory.address.bits !== 32 || memory.address.unit !== "bytes") {
  throw Error("address width/unit lost");
}
console.log(
  "PASS explicit integer semantics wrap and interpret widths without JS coercion",
);
