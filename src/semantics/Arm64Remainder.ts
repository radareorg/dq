import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

function reg(e: IRExpression) {
  return e instanceof RegisterExpression ? e.register.name : undefined;
}

function imm(e: IRExpression) {
  return e instanceof ConstantExpression ? Number(e.constant.value) : undefined;
}

function binary(e: IRExpression, op: string): e is BinaryOpExpression {
  return e instanceof BinaryOpExpression && !e.floating && e.op === op;
}

// Recognize the signed high-half reciprocal, correction towards zero,
// and subtraction of q * (1 + 2^k). Do this before W/X alias propagation.
export function recoverArm64Remainders(insts: IRInstruction[]): void {
  for (let i = 2; i + 6 < insts.length; i++) {
    if (insts[i].mnemonic !== "smull") continue;
    const run = insts.slice(i - 2, i + 7);
    if (
      run[0].mnemonic !== "mov" || run[1].mnemonic !== "movk" ||
      run[3].mnemonic !== "lsr" || run[4].mnemonic !== "lsr" ||
      run.some((inst, j) =>
        inst.setsFlags || inst.unlifted?.length ||
        inst.sourceStatement || instructionExprs(inst).length !== 1 ||
        !(inst.expr instanceof AssignExpression) ||
        (j > 0 && inst.addr !== run[j - 1].endAddr)
      )
    ) continue;
    const effects = run.map((inst) => inst.expr as AssignExpression);
    const [lo, hi, product, sign, high, correction, scale, sub, kill] = effects
      .map((e) => e.src);
    const q = reg(effects[1].dst), tmp = reg(effects[3].dst);
    if (!q || !/^w\d+$/.test(q) || !tmp || !/^x\d+$/.test(tmp)) continue;
    const wide = "x" + q.slice(1), bit = "w" + tmp.slice(1);
    const destinations = [q, q, wide, tmp, wide, q, q, q];
    if (
      wide === tmp || destinations.some((r, j) => reg(effects[j].dst) !== r)
    ) continue;
    if (
      imm(lo) === undefined || !binary(product, "*") ||
      !binary(product.left, "signext") || imm(product.left.right) !== 32 ||
      !binary(product.right, "signext") || imm(product.right.right) !== 32 ||
      reg(product.right.left) !== q
    ) continue;
    if (
      !binary(sign, ">>") ||
      reg(sign.left) !== wide || imm(sign.right) !== 63 ||
      !binary(high, ">>") || reg(high.left) !== wide ||
      imm(high.right) !== 32 ||
      !binary(correction, "+") || reg(correction.left) !== q ||
      reg(correction.right) !== bit
    ) continue;
    if (
      !binary(scale, "+") || reg(scale.left) !== q ||
      !binary(scale.right, "<<") ||
      reg(scale.right.left) !== q || !binary(sub, "-") || reg(sub.right) !== q
    ) continue;
    const x = reg(product.left.left);
    if (
      !x || !/^w\d+$/.test(x) || x === q || x === bit || reg(sub.left) !== x
    ) continue;
    // The correction scratch must be dead even on all successor paths.
    const independent = (e: IRExpression) =>
      e instanceof ConstantExpression ||
      e instanceof RegisterExpression && ![tmp, bit].includes(e.register.name);
    if (
      ![tmp, bit].includes(reg(effects[8].dst) ?? "") ||
      !(independent(kill) ||
        binary(kill, "+") && independent(kill.left) && independent(kill.right))
    ) continue;
    const shift = imm(scale.right.right), magic = imm(hi);
    if (
      !shift || shift < 1 || shift > 30 || !magic || magic < 1 ||
      magic >= 2 ** 31
    ) continue;
    const d = 1 + 2 ** shift;
    // 0 < m*d - 2^32 <= 2 bounds the reciprocal error by 1/d
    // over the entire signed 32-bit domain (including INT_MIN).
    const error = magic * d - 2 ** 32;
    if (error <= 0 || error > 2) continue;
    const divisor = new IRConstant(d, 32);
    const expr = new BinaryOpExpression(
      BinaryOperator.SMod,
      sub.left,
      new ConstantExpression(divisor),
      integerSemantics(32, true),
    );
    const dst = effects[7].dst as RegisterExpression;
    insts.splice(
      i - 2,
      8,
      new IRInstruction(
        run[0].addr,
        run[7].endAddr,
        IROpcode.Mod,
        [dst.register, (sub.left as RegisterExpression).register, divisor],
        new AssignExpression(dst, expr),
        undefined,
        "smod",
      ),
    );
  }
}
