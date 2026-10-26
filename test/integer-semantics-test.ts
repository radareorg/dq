import { IRConstant, IRMemoryRef, IRRegister } from "../src/ir/IR.ts";
import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";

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
for (const bits of [8, 16, 32, 64, 128]) {
  const width = BigInt(bits),
    sign = 1n << (width - 1n),
    max = (1n << width) - 1n;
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
