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
    const [reg, rhs] = cmp.operands;
    if (
      !(reg instanceof IRRegister) || !/^[wx]\d+$/.test(reg.name) ||
      !(rhs instanceof IRConstant || rhs instanceof IRRegister &&
          /^[wx]\d+$/.test(rhs.name) && rhs.name[0] === reg.name[0])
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
        const range: [number, number] = [cmp.addr, cmp.endAddr];
        const right = rhs instanceof IRRegister
          ? new VarRefExpr(range, rhs.name)
          : new ConstExpr(range, rhs.value as any);
        let op: BinaryOperator;
        const unsigned = /^(lo|cc|hs|cs)$/.test(code);
        if (cmp.mnemonic === "cmp" && /^(eq|ne)$/.test(code)) {
          op = code === "eq" ? BinaryOperator.Eq : BinaryOperator.Ne;
        } else if (unsigned) {
          op = /^(lo|cc)$/.test(code) ? BinaryOperator.Lt : BinaryOperator.Ge;
          if (cmp.mnemonic === "cmn") {
            if (!(right instanceof ConstExpr)) break;
            const value = Number(right.value);
            if (
              bits !== 32 || !Number.isSafeInteger(value) || value <= 0 ||
              value >= 2 ** bits
            ) break;
            right.value = 2 ** bits - value;
          }
        } else break;
        const view = (v: VarRefExpr) => {
          if (!unsigned) return v;
          const cast = new CastExpr(
            range,
            TypeInfo.integer(bits, false) as any,
            v,
          );
          cast.registerTruncation = true;
          return cast;
        };
        const test = new BinaryExpr(
          range,
          op,
          view(new VarRefExpr(range, reg.name)),
          right instanceof VarRefExpr ? view(right) : right,
        );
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
        (dst.name.slice(1) === reg.name.slice(1) ||
          rhs instanceof IRRegister && dst.name.slice(1) === rhs.name.slice(1))
      ) overwritten = true;
    }
  }
}
