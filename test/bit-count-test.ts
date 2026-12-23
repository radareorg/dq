import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  BinaryExpr,
  ConstExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator as Op, UnaryOperator as U } from "../src/ir/IRTypes.ts";
import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import { liftBitScans } from "../src/semantics/BitScans.ts";
import { recoverBitCount } from "../src/passes/BitCount.ts";
function check(ok: boolean, why: string) {
  if (!ok) throw Error(why);
}
const range: [number, number] = [0, 4], x = new VarRefExpr(range, "x");
const bits = integerSemantics(32);
const reverse = new UnaryExpr(range, U.BitReverse, x);
reverse.integer = bits;
const count = new BinaryExpr(range, Op.Clz, reverse, new ConstExpr(range, 32));
count.integer = bits;
const folded = recoverBitCount(count);
check(
  folded instanceof BinaryExpr && folded.op === Op.Ctz && folded.left === x,
  "clz of reversed word",
);
reverse.integer = integerSemantics(64);
check(recoverBitCount(count) === count, "mixed widths");
const sub = new BinaryExpr(range, Op.Sub, x, new ConstExpr(range, 1));
const neg = new UnaryExpr(range, U.BitwiseNot, x);
const mask = new BinaryExpr(range, Op.And, neg, sub);
const pop = new UnaryExpr(range, U.PopCount, mask);
sub.integer =
  neg.integer =
  mask.integer =
  pop.integer =
    bits;
check(recoverBitCount(pop) instanceof BinaryExpr, "software ctz");
neg.operand = new VarRefExpr(range, "y");
check(recoverBitCount(pop) === pop, "mismatched input");
for (const width of [8, 16, 32, 64]) {
  for (let i = 0; i <= width; i++) {
    const raw = 1n << BigInt(i);
    const c = foldIntegerBinary(
      Op.Ctz,
      new IRConstant(raw, 64),
      new IRConstant(width, 64),
      integerSemantics(64),
    );
    check(Number(c?.value) === i, "trailing zeros " + i + " of " + width);
  }
}
const arch = ArchModel.fromRegisterProfile({
  reg_info: ["eax", "ecx", "edi"].map((name, i) => ({
    name,
    size: 32,
    offset: i * 32,
    type_str: "gpr",
  })),
});
function scan(mask: number, flags = true, bytes = "0fbdcf") {
  const fn = new IRFunction("scan", 0);
  const src = new IRRegister("edi", 32), dst = new IRRegister("ecx", 32);
  const input = new RegisterExpression(src);
  fn.addInstruction(
    new IRInstruction(
      0,
      3,
      IROpcode.Or,
      [],
      new AssignExpression(
        input,
        new BinaryOpExpression(
          "|",
          input,
          new ConstantExpression(new IRConstant(mask, 32)),
        ),
      ),
    ),
    0,
  );
  const move = new IRInstruction(3, 6, IROpcode.Invalid, [dst, src]);
  move.unlifted = ["GOTO"];
  move.operandSource = "opex";
  move.mnemonic = "bsr";
  move.bytes = bytes;
  fn.addInstruction(move, 0);
  const next = new IRInstruction(6, 9, IROpcode.Xor, []);
  next.mnemonic = "xor";
  next.setsFlags = flags;
  fn.addInstruction(next, 0);
  liftBitScans(fn, arch);
  return move;
}
check(!scan(1).unlifted, "nonzero scan");
check(
  !!scan(0).unlifted && !!scan(1, false).unlifted &&
    !!scan(1, true, "0fbdce").unlifted,
  "zero, live flags or mismatched encoding",
);
