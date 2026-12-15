import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// ARM leaves NZCV intact during ordinary moves and loads. Sample a
// comparison before such a write destroys an operand used by a select.
// Operate within a block only and require a known non-flag-setting gap.
export function captureArmComparisons(block: IRBasicBlock): void {
  const insts = block.instructions;
  for (const [i, cmp] of insts.entries()) {
    if (
      !["cmp", "cmn"].includes(cmp.mnemonic ?? "") || cmp.sourceStatement ||
      instructionHasStateBarrier(cmp) || cmp.operands.length !== 2
    ) continue;
    const [reg, imm] = cmp.operands;
    if (
      !(reg instanceof IRRegister) || !/^[wx]\d+$/.test(reg.name) ||
      !(imm instanceof IRConstant)
    ) continue;
    const bits = reg.name.startsWith("w") ? 32 : 64;
    let overwritten = false;
    for (const use of insts.slice(i + 1, i + 6)) {
      if (
        use.setsFlags || use.unlifted?.length || instructionHasStateBarrier(use)
      ) break;
      if (use.opcode === IROpcode.Cmov) {
        if (!overwritten || use.sourceCondition) break;
        const code = (use as any).condCode?.toLowerCase();
        const value = Number(imm.value);
        if (!Number.isSafeInteger(value)) break;
        let op: BinaryOperator;
        let bound = value;
        if (cmp.mnemonic === "cmp" && /^(eq|ne)$/.test(code)) {
          op = code === "eq" ? BinaryOperator.Eq : BinaryOperator.Ne;
        } else if (
          cmp.mnemonic === "cmn" && /^(lo|cc|hs|cs)$/.test(code) &&
          bits === 32 && value > 0 && value < 2 ** 32
        ) {
          op = code === "lo" || code === "cc"
            ? BinaryOperator.Lt
            : BinaryOperator.Ge;
          bound = 2 ** bits - value;
        } else break;
        const range: [number, number] = [cmp.addr, cmp.endAddr];
        const test = new BinaryExpr(
          range,
          op,
          new VarRefExpr(range, reg.name),
          new ConstExpr(range, bound),
        );
        if (cmp.mnemonic === "cmn") {
          test.left = new CastExpr(
            range,
            TypeInfo.integer(bits, false) as any,
            test.left,
          );
        }
        const name = "predicate_" + cmp.addr.toString(16);
        cmp.sourceStatement = new VariableDeclNode(
          range,
          name,
          TypeInfo.boolean() as any,
          test,
        );
        use.sourceCondition = new VarRefExpr(range, name, TypeInfo.boolean());
        break;
      }
      if (!/^(mov|adrp|ldr)$/.test(use.mnemonic ?? "")) break;
      const dst = use.operands[0];
      if (
        dst instanceof IRRegister && /^[wx]\d+$/.test(dst.name) &&
        dst.name.slice(1) === reg.name.slice(1)
      ) overwritten = true;
    }
  }
}
