import { ArchModel } from "../arch/ArchUtils.ts";
import { scratchDead } from "../ir/Scratch.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { reciprocalDivisor } from "../ir/Reciprocal.ts";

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
export function recoverArm64Remainders(
  insts: IRInstruction[],
  arch = ArchModel.fromRegisterProfile(),
  successors?: ReadonlySet<IRBasicBlock>,
): void {
  for (let i = 2; i + 4 < insts.length; i++) {
    if (insts[i].mnemonic !== "smull") continue;
    // Either add the product's top bit or subtract the arithmetic
    // sign mask of the original dividend. The multiplier is positive.
    const addSign = insts[i + 2].mnemonic === "lsr";
    const end = i + (addSign ? 6 : 5);
    if (end > insts.length) continue;
    const run = insts.slice(i - 2, end);
    if (
      run[0].mnemonic !== "mov" || run[1].mnemonic !== "movk" ||
      run[3].mnemonic !== "lsr" ||
      run.some((inst, j) =>
        inst.setsFlags || inst.unlifted?.length ||
        inst.sourceStatement || instructionExprs(inst).length !== 1 ||
        !(inst.expr instanceof AssignExpression) ||
        (j > 0 && inst.addr !== run[j - 1].endAddr)
      )
    ) continue;
    const effects = run.map((inst) => inst.expr as AssignExpression);
    const [lo, hi, product] = effects.map((e) => e.src);
    const [high, correction, scale, sub] = effects.slice(-4).map((e) => e.src);
    const q = reg(effects[1].dst);
    const dst = effects.at(-1)!.dst;
    if (
      !q || !/^w\d+$/.test(q) || !(dst instanceof RegisterExpression) ||
      !/^w\d+$/.test(dst.register.name)
    ) continue;
    const wide = "x" + q.slice(1);
    if (
      reg(effects[0].dst) !== q || reg(effects[2].dst) !== wide ||
      reg(effects.at(-4)!.dst) !== wide || reg(effects.at(-3)!.dst) !== q ||
      reg(effects.at(-2)!.dst) !== q
    ) continue;
    if (
      imm(lo) === undefined || !binary(product, "*") ||
      !binary(product.left, "signext") || imm(product.left.right) !== 32 ||
      !binary(product.right, "signext") || imm(product.right.right) !== 32 ||
      reg(product.right.left) !== q
    ) continue;
    const x = reg(product.left.left);
    if (
      !x || !/^w\d+$/.test(x) || x === q ||
      !binary(high, ">>") || reg(high.left) !== wide ||
      imm(high.right) !== 32 ||
      !binary(correction, addSign ? "+" : "-") || reg(correction.left) !== q ||
      !binary(scale, "+") || reg(scale.left) !== q ||
      !binary(scale.right, "<<") || reg(scale.right.left) !== q ||
      !binary(sub, "-") || reg(sub.left) !== x || reg(sub.right) !== q
    ) continue;
    const scratch = dst.register.name === q ? [] : [wide];
    if (addSign) {
      const tmp = reg(effects[3].dst), sign = effects[3].src;
      if (
        !tmp || !/^x\d+$/.test(tmp) || tmp === wide ||
        !binary(sign, ">>") || reg(sign.left) !== wide || imm(sign.right) !== 63
      ) continue;
      const bit = "w" + tmp.slice(1);
      if (bit === x || reg(correction.right) !== bit) continue;
      if (dst.register.name !== bit) scratch.push(tmp);
    } else {
      const sign = correction.right;
      if (
        !binary(sign, "asr") || reg(sign.left) !== x || imm(sign.right) !== 31
      ) continue;
    }
    if (!scratchDead(arch, scratch, insts.slice(end), successors)) continue;
    const shift = imm(scale.right.right), magic = imm(hi);
    if (
      !Number.isInteger(shift) || !shift || shift < 1 || shift > 30 ||
      !Number.isInteger(magic) || !magic || magic < 1 ||
      magic >= 2 ** 31
    ) continue;
    const d = 1 + 2 ** shift;
    if (reciprocalDivisor(32, BigInt(magic), 32n, true) !== BigInt(d)) continue;
    const divisor = new IRConstant(d, 32);
    const expr = new BinaryOpExpression(
      BinaryOperator.SMod,
      sub.left,
      new ConstantExpression(divisor),
      integerSemantics(32, true),
    );
    insts.splice(
      i - 2,
      run.length,
      new IRInstruction(
        run[0].addr,
        run.at(-1)!.endAddr,
        IROpcode.Mod,
        [dst.register, (sub.left as RegisterExpression).register, divisor],
        new AssignExpression(dst, expr),
        undefined,
        "smod",
      ),
    );
  }
}
