import {
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConstExpr,
  type ExprNode,
  FunctionNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { rewriteExpressions } from "../src/ast/AstTraversal.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { reciprocalDivisor } from "../src/ir/Reciprocal.ts";
import {
  recoverConstantDivision,
  recoverDivisionLeaf,
} from "../src/passes/ReverseStrengthReduction.ts";

// Exhaust every accepted byte reciprocal and every input, including -128
// and negative exact multiples. This also covers non-minimal shift counts.
for (const signed of [true, false]) {
  for (let m = 1n; m < 256n; m++) {
    for (let shift = 8n; shift < 16n; shift++) {
      const d = reciprocalDivisor(8, m, shift, signed);
      if (!d) continue;
      for (let x = signed ? -128n : 0n; x < (signed ? 128n : 256n); x++) {
        const q = ((x * m) >> shift) + (x < 0n ? 1n : 0n);
        if (x / d !== q) throw Error(`${x} / ${d} via ${m}, ${shift}`);
      }
    }
  }
}

const r: [number, number] = [12, 24];
function variable(bits: number, name = "value") {
  const x = new VarRefExpr(r, name);
  x.integer = integerSemantics(bits);
  return x;
}
const n = (value: number | bigint) => new ConstExpr(r, value);
function op(kind: Op, left: ExprNode, right: ExprNode, bits = 64) {
  const e = new BinaryExpr(r, kind, left, right);
  e.integer = integerSemantics(bits);
  return e;
}
const word = (e: ExprNode) => new CastExpr(r, TypeInfo.integer(32, false), e);
function check(e: ExprNode, want: string) {
  const result = rewriteExpressions(e, recoverConstantDivision);
  if (result.toString() !== want || result.addrRange !== r) {
    throw Error(`expected ${want}, got ${result}`);
  }
}
function unsigned(bits = 32, m = 0xcccccccdn, shift = 35, width = bits * 2) {
  return op(Op.Shr, op(Op.Mul, variable(bits), n(m), width), n(shift), width);
}
check(unsigned(), "(value / 10)");
check(unsigned(8, 171n, 9), "(value / 3)");
check(unsigned(16, 0xcccdn, 19), "(value / 10)");
check(unsigned(64, 0xcccccccccccccccdn, 67), "(value / 10)");
const highHalf = () => unsigned(32, 0xcccccccdn, 32);
check(op(Op.Shr, word(highHalf()), n(3)), "(value / 10)");
check(op(Op.Shr, highHalf(), n(3), 32), "(value / 10)");
const twice = () => word(op(Op.Add, word(unsigned()), word(unsigned())));
const scaled = op(Op.Add, twice(), op(Op.Mul, n(4), twice()));
check(word(op(Op.Sub, variable(32), scaled)), "(uint32_t)(value % 10)");
check(
  word(op(Op.Sub, variable(32, "other"), op(Op.Mul, unsigned(), n(10)))),
  "(uint32_t)(other - ((value / 10) * 10))",
);
check(
  word(op(Op.Sub, variable(32), op(Op.Mul, unsigned(), n(9)))),
  "(uint32_t)(value - ((value / 10) * 9))",
);

function signed(name = "value", correction = 31, multiplier = -1840700269) {
  const high = (name: string) => {
    const x = variable(32, name);
    const wide = op(Op.SignExt, x, n(32));
    const product = op(Op.Mul, n(multiplier), wide);
    return word(op(Op.Add, x, op(Op.Shr, product, n(32))));
  };
  const sar = op(Op.Sar, high("value"), n(2));
  sar.integer = integerSemantics(64, true, 32);
  return word(op(Op.Add, sar, op(Op.Shr, high(name), n(correction))));
}
check(signed(), "(uint32_t)(value ~/ 7)");
const negativeScale = word(op(Op.Sub, signed(), op(Op.Shl, signed(), n(3))));
check(
  word(
    op(
      Op.Add,
      word(op(Op.Add, variable(32, "a"), variable(32))),
      negativeScale,
    ),
  ),
  "(uint32_t)(a + (value ~% 7))",
);

const fp = unsigned(),
  missing = unsigned(),
  wideInput = unsigned(64, 0xcccccccdn, 35, 64);
fp.floating = true;
missing.integer = undefined;
for (
  const e of [
    unsigned(16, 0x924an, 18),
    op(Op.Shr, new CastExpr(r, TypeInfo.integer(16, false), highHalf()), n(3)),
    op(Op.Shr, new CastExpr(r, TypeInfo.integer(32, true), highHalf()), n(3)),
    unsigned(32, 0xcccccccen),
    unsigned(32, 0xcccccccdn, 31),
    unsigned(32, 0xcccccccdn, 35, 32),
    wideInput,
    fp,
    missing,
    signed("other"),
    signed("value", 30),
    signed("value", 31, -1840700270),
    op(
      Op.Shr,
      op(
        Op.Mul,
        new CastExpr(r, TypeInfo.integer(32, true), variable(32)),
        n(0xcccccccd),
      ),
      n(35),
    ),
  ]
) check(e, e.toString());

for (const signName of ["value", "unrelated"]) {
  const high = op(
    Op.Shr,
    op(Op.Mul, op(Op.SignExt, variable(32), n(32)), n(0x55555556)),
    n(32),
  );
  const sign = op(Op.Sar, variable(32, signName), n(31), 32);
  const q = word(op(Op.Sub, word(high), sign, 32));
  const result = rewriteExpressions(q, recoverConstantDivision);
  if (result.toString().includes("~/ 3") !== (signName === "value")) {
    throw Error("signed correction input");
  }
}
for (const width of [32, 16]) {
  const type = TypeInfo.integer(32, false),
    slot = TypeInfo.integer(width, false);
  const fn = new FunctionNode(
    r,
    "divide",
    { name: "divide", parameters: [{ name: "value", type }], returnType: type },
    new BlockNode(r, [
      new VariableDeclNode(r, "top", slot, highHalf()),
      new ReturnNode(r, op(Op.Shr, new VarRefExpr(r, "top"), n(3), 32)),
    ]),
  );
  const ok = recoverDivisionLeaf(fn, new Map([["top", slot], ["value", type]]));
  if (
    ok !== (width === 32) || ok && !fn.body.toString().includes("value / 10")
  ) throw Error("preserve high word through local " + width);
}
