// test/simd-lane-fold-test.ts
// Folding per-byte NEON lane reconstruction back into whole-register bitwise
// ops — and, critically, NOT folding byte-wise arithmetic (carries would make
// that unsound) or incomplete lane runs.

import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { SimdLaneFold } from "../src/structurer/SimdLaneFold.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const U64 = (1n << 64n) - 1n;
const R: [number, number] = [0, 0];
const v = (name: string) => new VarRefExpr(R, name);
const c = (val: number | bigint) => new ConstExpr(R, val as any);
const bin = (op: BinaryOperator, l: any, r: any) => new BinaryExpr(R, op, l, r);

// One lane-k reconstruction statement: T = (T & ~(0xff<<8k)) | (laneT OP laneS)<<8k
function laneUpdate(
  target: string,
  source: string,
  op: BinaryOperator,
  k: number,
): AssignmentNode {
  const shift = 8 * k;
  const laneOf = (name: string) =>
    k === 0
      ? bin(BinaryOperator.And, v(name), c(0xff))
      : bin(
        BinaryOperator.And,
        bin(BinaryOperator.Shr, v(name), c(shift)),
        c(0xff),
      );
  const comb = bin(op, laneOf(target), laneOf(source));
  const masked = bin(BinaryOperator.And, c(0xff), comb);
  const contrib = k === 0 ? masked : bin(BinaryOperator.Shl, masked, c(shift));
  const maskConst = U64 ^ (0xffn << BigInt(shift));
  const value = bin(
    BinaryOperator.Or,
    bin(BinaryOperator.And, c(maskConst), v(target)),
    contrib,
  );
  return new AssignmentNode([k, k + 1], v(target), value);
}

const lanes = (op: BinaryOperator, count = 8) =>
  Array.from({ length: count }, (_, k) => laneUpdate("q1", "q0", op, k));

// A complete 8-lane OR run collapses to `q1 = q1 | q0`.
{
  const stmts = lanes(BinaryOperator.Or);
  new SimdLaneFold().fold(stmts);
  const folded = stmts[0] as AssignmentNode;
  const val = folded?.value as BinaryExpr;
  assert(
    "eight OR lanes fold to a single whole-register or",
    stmts.length === 1 && folded.kind === AstKind.Assignment &&
      val.op === BinaryOperator.Or &&
      (val.left as VarRefExpr).name === "q1" &&
      (val.right as VarRefExpr).name === "q0",
  );
}

// A complete 8-lane AND run folds too.
{
  const stmts = lanes(BinaryOperator.And);
  new SimdLaneFold().fold(stmts);
  assert(
    "eight AND lanes fold to a single whole-register and",
    stmts.length === 1 &&
      ((stmts[0] as AssignmentNode).value as BinaryExpr).op ===
        BinaryOperator.And,
  );
}

// Byte-wise ADD must NOT fold: carries do not cross lanes, so `q1 = q1 + q0`
// would change the result.
{
  const stmts = lanes(BinaryOperator.Add);
  new SimdLaneFold().fold(stmts);
  assert("eight ADD lanes are left untouched", stmts.length === 8);
}

// An incomplete run (7 of 8 lanes) is not a whole-register op: leave it.
{
  const stmts = lanes(BinaryOperator.Or, 7);
  new SimdLaneFold().fold(stmts);
  assert("a seven-lane run does not fold", stmts.length === 7);
}

// A run with a wrong mask (byte not actually cleared) must not fold.
{
  const stmts = lanes(BinaryOperator.Or);
  // Corrupt lane 3's mask so it no longer clears exactly byte 3.
  ((stmts[3] as AssignmentNode).value as BinaryExpr).left =
    bin(BinaryOperator.And, c(U64), v("q1"));
  new SimdLaneFold().fold(stmts);
  assert("a run with a wrong lane mask does not fold", stmts.length === 8);
}
