import { EsilParser } from "../src/r2/esil.ts";
import {
  BinaryExpr,
  ConstExpr,
  type ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op, UnaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverPermutation } from "../src/passes/BitPermutation.ts";
function check(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}
const parser = new EsilParser();
const exprs = parser.parseAll("x,tmp,=,y,tmp,|=,z,tmp,|=,tmp,r0,=");
check(
  exprs.length === 1 && exprs[0].toString() === "r0 = ((x | y) | z)",
  String(exprs),
);
const overwrite = parser.parseAll("x,tmp,=,z,tmp,=,tmp,r0,=");
check(
  overwrite.length === 1 && overwrite[0].toString() === "r0 = z",
  String(overwrite),
);
const r: [number, number] = [4, 8];
const num = (n: number) => new ConstExpr(r, n);
function reverse(
  width: number,
  step: number,
  mixed = false,
  omit = false,
  volatile = false,
) {
  const bin = (op: Op, a: ExprNode, b: ExprNode) => {
    const e = new BinaryExpr(r, op, a, b);
    e.integer = integerSemantics(width);
    return e;
  };
  const parts: ExprNode[] = [];
  for (let i = 0; i < width; i += step) {
    if (omit && i === 0) continue;
    const x = new VarRefExpr(
      r,
      mixed && i === 0 ? "y" : "x",
      volatile
        ? new TypeInfo("volatile uint32_t", width)
        : TypeInfo.integer(width, false),
    );
    parts.push(
      bin(
        Op.Shl,
        bin(Op.And, bin(Op.Shr, x, num(i)), num((1 << step) - 1)),
        num(width - step - i),
      ),
    );
  }
  return parts.reduce((l, h) => bin(Op.Or, l, h));
}
for (const width of [16, 32, 64]) {
  for (const step of [1, 8]) {
    const result = recoverPermutation(reverse(width, step));
    check(
      result instanceof UnaryExpr &&
        result.op ===
          (step === 8 ? UnaryOperator.ByteSwap : UnaryOperator.BitReverse) &&
        result.integer?.bits === width,
      "permutation width " + width,
    );
  }
}
for (
  const bad of [
    reverse(32, 8, true),
    reverse(32, 8, false, true),
    reverse(32, 8, false, false, true),
  ]
) {
  check(
    recoverPermutation(bad) === bad,
    "reject incomplete, mixed and volatile permutations",
  );
}
