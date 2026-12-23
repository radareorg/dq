import {
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { rotateValue } from "../src/passes/Rotate.ts";
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  n = (x: number) => new ConstExpr(r, x);
for (const bits of [32, 64]) {
  const x = v("x"), y = v("y"), count = v("n");
  const op = (
    code: Op,
    a: BinaryExpr | VarRefExpr | ConstExpr,
    b: BinaryExpr | VarRefExpr | ConstExpr,
  ) => {
    const e = new BinaryExpr(r, code, a, b);
    e.integer = integerSemantics(bits);
    return e;
  };
  const k = op(Op.And, count, n(bits - 1)), other = op(Op.Sub, n(bits), k);
  const l = op(Op.Shl, x, k), right = op(Op.Shr, x, other);
  const pair = op(Op.Or, l, right);
  const condition = op(Op.Eq, k, n(0));
  const test = new ConditionalExpr(r, condition, x, pair);
  if (rotateValue(test, bits)?.op !== Op.RotL) throw Error("guarded rotate");
  if (
    rotateValue(op(Op.Or, op(Op.Shr, x, k), op(Op.Shl, x, other)), bits)?.op !==
      Op.RotR
  ) throw Error("right");
  if (
    !rotateValue(
      op(Op.Or, op(Op.Shr, x, n(5)), op(Op.Shl, x, n(bits - 5))),
      bits,
    )
  ) throw Error("constant");
  for (
    const bad of [
      new ConditionalExpr(r, condition, y, pair),
      op(
        Op.Or,
        op(Op.Shl, x, other),
        op(
          Op.Shr,
          x,
          op(Op.Sub, n(bits), op(Op.And, op(Op.Sub, n(0), count), n(bits - 1))),
        ),
      ),
      op(Op.Or, l, op(Op.Sar, x, other)),
      op(Op.Or, l, op(Op.Shr, y, other)),
      op(Op.Or, l, op(Op.Shr, x, op(Op.Sub, n(bits - 1), k))),
      op(
        Op.Or,
        op(Op.Shl, x, count),
        op(Op.Shr, x, op(Op.Sub, n(bits), count)),
      ),
      op(
        Op.Or,
        l,
        op(Op.Shr, x, op(Op.Sub, n(bits), op(Op.And, y, n(bits - 1)))),
      ),
    ]
  ) if (rotateValue(bad, bits)) throw Error("unsafe rotate " + bad);
}
