import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
} from "../ast/HighLevelAST.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import {
  invertComparisonOperator,
  invertCondition as invertComparison,
} from "../ast/Condition.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  branchTarget,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  isPlainValue,
  memoryBitWidth,
  MemoryExpression,
  memoryReference,
  OpaqueValueExpression,
  operandLiteral,
  operandName,
  RegisterExpression,
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import {
  overflowExpression,
  signedArmWord,
} from "../semantics/ArmPredicates.ts";
export { overflowExpression };
import {
  cmnThreshold,
  conditionCodeToOperator,
  flagComparison,
  isCompareBranchMnemonic,
  isConditionalCompare,
  normalizeMnemonic,
  selectConditionCode,
  zeroBranchOperator,
} from "../arch/Instructions.ts";

/**
 * The comparison an AArch64 condition code tests after `fcmp`: unordered
 * (NaN) outcomes fold into the nearest ordered operator, which is how the
 * source spelled them (`a > b` is `gt`, `a < b` is `mi`/`lo`).
 */
export function floatConditionOperator(
  code: string,
): BinaryOperator | undefined {
  return ({
    eq: BinaryOperator.Eq,
    ne: BinaryOperator.Ne,
    gt: BinaryOperator.Gt,
    hi: BinaryOperator.Gt,
    ge: BinaryOperator.Ge,
    hs: BinaryOperator.Ge,
    cs: BinaryOperator.Ge,
    pl: BinaryOperator.Ge,
    lt: BinaryOperator.Lt,
    lo: BinaryOperator.Lt,
    cc: BinaryOperator.Lt,
    mi: BinaryOperator.Lt,
    le: BinaryOperator.Le,
    ls: BinaryOperator.Le,
  } as Record<string, BinaryOperator>)[code.replace(/^b\.?/, "")];
}

/** `fcmp a, b` followed by a consumer of condition `code`, as `a op b`. */
export function floatComparison(
  range: [number, number],
  code: string,
  left: ExprNode,
  right: ExprNode,
  operandBits?: number,
): BinaryExpr | undefined {
  const op = floatConditionOperator(code);
  if (!op) return undefined;
  const bits = (operandBits ?? left.typeInfo?.size) === 32 ? 32 : 64;
  if (right instanceof ConstExpr && typeof right.value === "number") {
    right = new ConstExpr(right.addrRange, right.value, TypeInfo.float(bits));
  }
  const comparison = new BinaryExpr(range, op, left, right);
  if (operandBits === 32 || operandBits === 64) {
    comparison.floatCompareBits = operandBits;
  }
  return comparison;
}

const fallbackArch = ArchModel.fromRegisterProfile();
const sameRegisterWithoutProfile = (a: string, b: string) =>
  fallbackArch.sameRegister(a, b);

/**
 * `vs`/`vc` after a flag-setting add or subtract: the signed overflow of
 * that operation, spelled `__overflow(a + b) != 0` (Swift's checked
 * arithmetic traps on `b.vs`). `undefined` when the destination overwrote
 * an operand, which would make the operands read the new value.
 */
export function overflowCondition(
  range: [number, number],
  code: string,
  producer: IRInstruction,
  operand: (op: IROperand) => ExprNode,
  sameRegister = sameRegisterWithoutProfile,
): BinaryExpr | undefined {
  if (code !== "vs" && code !== "vc") return undefined;
  const mnemonic = normalizeMnemonic(producer.mnemonic ?? "");
  const ops = producer.operands ?? [];
  const compare = mnemonic === "cmp" || mnemonic === "cmn";
  if (!compare && mnemonic !== "adds" && mnemonic !== "subs") return;
  const [a, b] = compare ? ops : ops.slice(1);
  if (!a || !b || ops.length !== (compare ? 2 : 3)) return undefined;
  if (!compare) {
    const dst = operandName(ops[0]);
    if (!dst) return;
    for (const input of [a, b]) {
      const name = operandName(input);
      if (name && sameRegister(name, dst)) return;
    }
  }
  const add = mnemonic === "adds" || mnemonic === "cmn";
  const arithmetic = new BinaryExpr(
    range,
    add ? BinaryOperator.Add : BinaryOperator.Sub,
    operand(a),
    operand(b),
  );
  return new BinaryExpr(
    range,
    code === "vs" ? BinaryOperator.Ne : BinaryOperator.Eq,
    overflowExpression(range, arithmetic),
    new ConstExpr(range, 0),
  );
}

/** AArch64 floating-point compares set NZCV from an unordered comparison. */
export function isFloatCompare(inst: IRInstruction): boolean {
  return /^fcmpe?$/.test(normalizeMnemonic(inst.mnemonic ?? ""));
}

export interface BranchConditionFact {
  branch: IRInstruction;
  branchIdx: number;
  cmp: IRInstruction;
  cmpIdx: number;
  condition: BinaryExpr;
  trueTarget?: number;
  falseTarget?: number;
}

// A three-way comparison can branch twice on one CMP. The second branch
// consumes those flags only if the first branch is its sole incoming edge.
export function predecessorCompare(
  current: IRBasicBlock,
  branch: IRInstruction,
  entry?: number,
): IRInstruction | undefined {
  if (
    current.addr === entry || current.instructions[0] !== branch ||
    current.predecessors.size !== 1
  ) return;
  const [pred] = current.predecessors;
  const first = pred.instructions.at(-1), cmp = pred.instructions.at(-2);
  const flagBranch = (i: IRInstruction) =>
    i.opcode === IROpcode.CJmp &&
    /^(?:(?:b\.?|j)(?:eq|ne|ge|le|gt|lt|g|l|e|z|nz)|b\.?(?:hi|ls|lo|hs|cc|cs))$/
      .test(i.mnemonic ?? "") &&
    !i.setsFlags && !i.branchPredicate && !i.sourceCondition &&
    !i.sourceStatement && !i.unlifted?.length && !instructionHasStateBarrier(i);
  if (
    !first || !cmp || !flagBranch(first) || !flagBranch(branch) ||
    !pred.successors.has(current) ||
    cmp.mnemonic !== "cmp" || cmp.opcode !== IROpcode.Cmp ||
    cmp.endAddr !== first.addr || cmp.unlifted?.length ||
    instructionHasStateBarrier(cmp) ||
    cmp.operands.length !== 2 || !(cmp.operands[0] instanceof IRRegister) ||
    !(cmp.operands[1] instanceof IRRegister ||
      cmp.operands[1] instanceof IRConstant)
  ) return;
  return cmp;
}

/** Only cross fully modelled register computations that preserve flags. */
export function preservesConditionFlags(
  inst: IRInstruction,
  arch: ArchModel,
): boolean {
  if (
    inst.opcode === IROpcode.Cmp || inst.setsFlags ||
    someRegisterWrite(
      inst,
      (name) => arch.isFlagRegister(name),
    )
  ) return false;
  // A normal load or store can preserve flags. The caller checks whether
  // an intervening store invalidated a comparison input.
  const registerEffect = (effect: IRExpression): boolean => {
    if (effect instanceof ConditionalEffectExpression) {
      return isPlainValue(effect.condition) &&
        [...effect.whenTrue, ...effect.whenFalse].every(registerEffect);
    }
    return effect instanceof AssignExpression &&
      (effect.dst instanceof RegisterExpression ||
        effect.dst instanceof MemoryExpression &&
          isPlainValue(effect.dst)) &&
      isPlainValue(effect.src);
  };
  const effects = instructionExprs(inst);
  if (effects.length) return effects.every(registerEffect);
  return inst.opcode === IROpcode.Nop ||
    (inst.opcode === IROpcode.Cmov &&
      inst.operands.length >= 3 &&
      inst.operands.slice(0, 3).every((operand) =>
        operand instanceof IRRegister
      ));
}

function operandBits(op: IROperand): number | undefined {
  const mem = memoryReference(op);
  if (mem) return memoryBitWidth(mem);
  if (op instanceof RegisterExpression) return op.register.size;
  if (op instanceof ConstantExpression) return op.constant.size;
  if (
    op && typeof op === "object" && "size" in op &&
    typeof op.size === "number"
  ) return op.size;
}

/** The flag producer fixes the comparison width independently of the
 * selected values and the eventual source parameter declarations. */
export function integerComparison(
  range: [number, number],
  code: string,
  operand: IROperand,
  left: ExprNode,
  right: ExprNode,
) {
  const op = conditionCodeToOperator(code);
  if (!op || /^(mi|pl|s|ns)$/.test(code)) return;
  const bits = operandBits(operand);
  const signed = /^(?:gt|ge|lt|le|g|l|nl|nge|nle|ng|jg|jge|jl|jle)$/.test(code);
  const test = new BinaryExpr(range, op, left, right);
  if (!bits || ![8, 16, 32, 64].includes(bits)) return test;
  test.integer = integerSemantics(bits, signed);
  // Preserve the strict-bound spelling only when the predecessor fits.
  if (
    op === BinaryOperator.Ge && signed && right instanceof ConstExpr &&
    (typeof right.value === "bigint" ||
      typeof right.value === "number" && Number.isSafeInteger(right.value))
  ) {
    const n = BigInt(right.value);
    if (n === BigInt.asIntN(bits, n) && n > -(1n << BigInt(bits - 1))) {
      test.op = BinaryOperator.Gt;
      test.right = new ConstExpr(
        range,
        typeof right.value === "bigint" ? n - 1n : right.value - 1,
      );
    }
  }
  return test;
}

export class ConditionRecovery {
  constructor(
    private insts: IRInstruction[],
    private mapOperandFn: (op: IROperand) => ExprNode,
    private sameRegister = sameRegisterWithoutProfile,
    private blocks?: ReadonlyMap<number, number>,
    private preservesFlags?: (inst: IRInstruction) => boolean,
  ) {}

  branchFactAt(branchIdx: number): BranchConditionFact | undefined {
    const branch = this.insts[branchIdx];
    if (branch?.opcode !== IROpcode.CJmp) return undefined;

    const predicate = branch.explicitPredicate &&
        branch.expr instanceof ConditionalEffectExpression
      ? branch.expr.condition
      : branch.branchPredicate;
    if (predicate) {
      return {
        branch,
        branchIdx,
        cmp: branch,
        cmpIdx: branchIdx,
        condition: new BinaryExpr(
          [branch.addr, branch.endAddr],
          BinaryOperator.Ne,
          this.mapOperandFn(predicate),
          new ConstExpr([branch.addr, branch.endAddr], 0),
        ),
        trueTarget: this.branchTarget(branch),
        falseTarget: this.fallthroughTarget(branch, this.insts[branchIdx + 1]),
      };
    }

    const sourceCondition = branch.sourceCondition;
    if (sourceCondition instanceof BinaryExpr) {
      return {
        branch,
        branchIdx,
        cmp: branch,
        cmpIdx: branchIdx,
        condition: sourceCondition,
        trueTarget: this.branchTarget(branch),
        falseTarget: this.fallthroughTarget(branch, this.insts[branchIdx + 1]),
      };
    }

    const directCondition = this.directBranchCondition(branch);
    if (directCondition) {
      return {
        branch,
        branchIdx,
        cmp: branch,
        cmpIdx: branchIdx,
        condition: directCondition,
        trueTarget: this.branchTarget(branch),
        falseTarget: this.fallthroughTarget(branch, this.insts[branchIdx + 1]),
      };
    }

    const cmp = this.nearestCompareBefore(branchIdx);
    if (!cmp) return undefined;

    const condition = this.conditionFromConsumer(branch, cmp.inst);
    if (!condition) return undefined;

    return {
      branch,
      branchIdx,
      cmp: cmp.inst,
      cmpIdx: cmp.idx,
      condition,
      trueTarget: this.branchTarget(branch),
      falseTarget: this.fallthroughTarget(branch, this.insts[branchIdx + 1]),
    };
  }

  nearestBranchFactBefore(
    beforeIdx: number,
    scanLimit = 64,
  ): BranchConditionFact | undefined {
    for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - scanLimit); i--) {
      const fact = this.branchFactAt(i);
      if (fact) return fact;
    }
    return undefined;
  }

  conditionForConsumer(
    consumerIdx: number,
    compareScanLimit = 8,
  ): BinaryExpr | undefined {
    const consumer = this.insts[consumerIdx];
    if (!consumer) return undefined;

    const cmp = this.nearestCompareBefore(consumerIdx, compareScanLimit);
    if (!cmp) return undefined;

    return this.conditionFromConsumer(consumer, cmp.inst);
  }

  conditionFromConsumer(
    consumer: IRInstruction,
    cmp: IRInstruction,
  ): BinaryExpr | undefined {
    if (isConditionalCompare(cmp)) {
      return this.conditionFromConditionalCompare(consumer, cmp);
    }
    const code = this.conditionCode(consumer);
    const range: [number, number] = [consumer.addr, consumer.endAddr];
    if (code === "vs" || code === "vc") {
      return overflowCondition(
        range,
        code,
        cmp,
        this.mapOperandFn,
        this.sameRegister,
      );
    }
    const op = code ? this.conditionOperator(code) : undefined;
    if (!op) return undefined;

    if (isFloatCompare(cmp)) {
      const [left, right] = cmp.operands ?? [];
      return left && right
        ? floatComparison(
          range,
          code!,
          this.mapOperandFn(left),
          this.mapOperandFn(right),
          left instanceof IRRegister ? left.size : undefined,
        )
        : undefined;
    }
    // ADDS followed by a carry test observes the wrapped sum already
    // stored in Rd. Carry is set exactly when that sum is below the
    // positive addend. Do not replay an in-place increment at the latch.
    const dst = cmp.operands[0], addend = cmp.operands[2];
    if (
      cmp.mnemonic === "adds" && cmp.setsFlags &&
      consumer.opcode === IROpcode.CJmp && consumer.addr === cmp.endAddr &&
      /^(?:lo|cc|hs|cs)$/.test(code ?? "") &&
      dst instanceof IRRegister && /^[wx]\d+$/.test(dst.name) &&
      dst.size === (dst.name[0] === "w" ? 32 : 64) &&
      cmp.expr instanceof AssignExpression &&
      cmp.expr.dst instanceof RegisterExpression &&
      cmp.expr.dst.register.name === dst.name &&
      cmp.expr.src instanceof BinaryOpExpression &&
      cmp.expr.src.op === BinaryOperator.Add &&
      addend instanceof IRConstant && Number(addend.value) > 0 &&
      Number(addend.value) < 2 ** 31 &&
      [cmp.expr.src.left, cmp.expr.src.right].some((value) =>
        value instanceof ConstantExpression &&
        Number(value.constant.value) === Number(addend.value)
      )
    ) {
      const noCarry = code === "lo" || code === "cc";
      const unit = Number(addend.value) === 1;
      const relation = unit
        ? noCarry ? BinaryOperator.Ne : BinaryOperator.Eq
        : noCarry
        ? BinaryOperator.Ge
        : BinaryOperator.Lt;
      const test = new BinaryExpr(
        range,
        relation,
        this.mapOperandFn(dst),
        new ConstExpr(range, unit ? 0 : addend.value),
      );
      test.integer = integerSemantics(dst.size);
      return test;
    }

    const aluResult = this.aluFlagExpression(cmp);
    if (aluResult) {
      return new BinaryExpr(range, op, aluResult, new ConstExpr(range, 0));
    }

    // A flag-setting subtraction that writes a real register (`subs Rd,Rn,Rm`,
    // as opposed to `cmp` = `subs wzr,...`) overwrites Rd — often an operand
    // (`subs w8,w8,w9`) — with the difference. Comparing the raw register then
    // reads the difference (`(i-count) < count`) instead of the original
    // operand. Resolve each side to its pre-subtraction reaching definition so
    // the condition compares the original values (`i < count`).
    // For an adjacent branch testing Z, the written difference itself
    // is live. Looking backwards for the old counter could cross a back
    // edge and substitute its preheader initializer on every iteration.
    if (
      consumer.opcode === IROpcode.CJmp && consumer.addr === cmp.endAddr &&
      (op === BinaryOperator.Eq || op === BinaryOperator.Ne) &&
      normalizeMnemonic(cmp.mnemonic ?? "") === "subs" &&
      cmp.expr instanceof AssignExpression &&
      cmp.expr.dst instanceof RegisterExpression &&
      cmp.expr.src instanceof BinaryOpExpression &&
      cmp.expr.src.op === BinaryOperator.Sub &&
      cmp.expr.src.left instanceof RegisterExpression &&
      cmp.expr.src.left.register.name === cmp.expr.dst.register.name &&
      /^[wx]\d+$/.test(cmp.expr.dst.register.name)
    ) {
      return new BinaryExpr(
        range,
        op,
        this.mapOperandFn(cmp.expr.dst.register),
        new ConstExpr(range, 0),
      );
    }
    const subOperands = this.resolvedSubtractionOperands(cmp);
    if (subOperands) {
      const result = new BinaryExpr(range, op, subOperands[0], subOperands[1]);
      if (
        cmp.expr instanceof AssignExpression &&
        cmp.expr.dst instanceof RegisterExpression &&
        /^(?:gt|lt|ge|le|g|l|hi|ls|lo|hs|cs|cc|a|ae|b|be)$/.test(code ?? "")
      ) {
        result.integer = integerSemantics(
          cmp.expr.dst.register.size,
          /^(?:gt|lt|ge|le|g|l)$/.test(code!),
        );
      }
      return result;
    }

    if (normalizeMnemonic(cmp.mnemonic ?? "") === "cmn") {
      const threshold = cmnThreshold(cmp, code ?? "");
      if (!threshold) return;
      const comparison = new BinaryExpr(
        range,
        op,
        this.mapOperandFn(cmp.operands[0]),
        new ConstExpr(range, threshold.value),
      );
      comparison.integer = integerSemantics(threshold.size, true);
      return comparison;
    }
    const operands = this.compareOperands(cmp);
    if (!operands) return undefined;

    let left = this.mapOperandFn(operands[0]),
      right = this.mapOperandFn(operands[1]);
    // A spill load is a bit pattern. On x86 the jump chooses signed or
    // unsigned ordering, even if an earlier mov zero-extended that load.
    // The ESIL subtraction itself may have the host word width.
    if (/^j(?:g|ge|l|le|a|ae|b|be)$/.test(code ?? "")) {
      const bits = operandBits(operands[0]);
      if (bits && [8, 16, 32, 64].includes(bits)) {
        const test = new BinaryExpr(range, op, left, right);
        test.integer = integerSemantics(bits, /^j[gl]/.test(code!));
        return test;
      }
    }
    // Branch conditions carry signedness independently of a variable's inferred
    // display type. Preserve an unsigned range guard even for a signed input.
    if (
      [
        BinaryOperator.Lt,
        BinaryOperator.Le,
        BinaryOperator.Gt,
        BinaryOperator.Ge,
      ].includes(op) &&
      /^(?:hi|ls|lo|hs|cc|cs|a|ae|b|be|ja|jae|jb|jbe|bhi|bls|blo|bhs|bcc|bcs)$/
        .test(code ?? "")
    ) {
      const bits = operandBits(operands[0]) ?? left.typeInfo?.size;
      if (
        bits && [8, 16, 32, 64].includes(bits) &&
        left.typeInfo?.signed !== false
      ) {
        const type = TypeInfo.integer(bits, false);
        // This is a register view. A checked Swift UInt conversion would
        // trap before the branch when the high bit of an input is set.
        const view = (value: ExprNode) => {
          const cast = new CastExpr(range, type, value);
          cast.registerTruncation = true;
          return cast;
        };
        left = view(left);
        right = view(right);
      }
    }
    return new BinaryExpr(range, op, left, right);
  }

  /**
   * Pre-subtraction operand expressions for a `subs Rd,Rn,Rm` flag setter that
   * writes a real register. `undefined` for `cmp` (dst discarded, operands are
   * safe) and non-subtraction flag setters.
   */
  private resolvedSubtractionOperands(
    cmp: IRInstruction,
  ): [ExprNode, ExprNode] | undefined {
    if (cmp.opcode === IROpcode.Cmp) return undefined;
    if (!cmp.setsFlags || !(cmp.expr instanceof AssignExpression)) {
      return undefined;
    }
    const src = cmp.expr.src;
    if (!(src instanceof BinaryOpExpression) || src.op !== BinaryOperator.Sub) {
      return undefined;
    }
    const cmpIdx = this.insts.indexOf(cmp);
    const left = this.resolvedSideExpr(src.left, cmpIdx);
    const right = this.resolvedSideExpr(src.right, cmpIdx);
    if (!left || !right) return undefined;
    return [left, right];
  }

  /**
   * Flag-setting ALU ops that are not subtractions (arm64 ands/adds/orrs,
   * x86 and/or/test) compare their RESULT against zero. Rebuild that
   * result from the source expression, resolving register reads one step
   * through their reaching assignment so `mov eax, [var]; and eax, 1; je`
   * renders as ((var & 1) == 0) instead of leaking the register.
   */
  private aluFlagExpression(cmp: IRInstruction): ExprNode | undefined {
    if (cmp.opcode === IROpcode.Cmp) return undefined;
    if (!cmp.setsFlags || !(cmp.expr instanceof AssignExpression)) {
      return undefined;
    }
    const src = cmp.expr.src;
    if (
      !(src instanceof BinaryOpExpression) || src.op === BinaryOperator.Sub
    ) {
      return undefined;
    }
    const cmpIdx = this.insts.indexOf(cmp);
    const left = this.resolvedSideExpr(src.left, cmpIdx);
    const right = this.resolvedSideExpr(src.right, cmpIdx);
    if (!left || !right) return undefined;
    return new BinaryExpr(
      [cmp.addr, cmp.endAddr],
      src.op as BinaryOperator,
      left,
      right,
    );
  }

  private resolvedSideExpr(
    side: unknown,
    cmpIdx: number,
  ): ExprNode | undefined {
    if (side instanceof ConstantExpression) {
      return this.mapOperandFn(side.constant);
    }
    if (!(side instanceof RegisterExpression)) return undefined;
    const reg = side.register;
    // One-step reaching definition: a memory load or constant substitutes
    // for the register name.
    for (let j = cmpIdx - 1; j >= Math.max(0, cmpIdx - 8); j--) {
      const inst = this.insts[j];
      if (!(inst?.expr instanceof AssignExpression)) continue;
      const dst = inst.expr.dst;
      if (
        !(dst instanceof RegisterExpression) ||
        dst.register.name !== reg.name
      ) {
        continue;
      }
      const value = inst.expr.src;
      if (value instanceof MemoryExpression) {
        // ldr w9, [x9, 12] destroys the pointer in x9. Replaying that
        // address at the comparison would dereference the load result.
        const { base, index } = value.memref;
        if (
          (base && this.sameRegister(base.name, reg.name)) ||
          (index && this.sameRegister(index.name, reg.name))
        ) break;
        return this.mapOperandFn(value.memref);
      }
      if (value instanceof ConstantExpression) {
        return this.mapOperandFn(value.constant);
      }
      break;
    }
    return this.mapOperandFn(reg);
  }

  /** Work backwards from the consumer. When skipped flags satisfy the
   * test, negate the guard and join with OR. Otherwise join with AND.
   * Check each input only across writes after its own comparison. */
  private conditionFromConditionalCompare(
    consumer: IRInstruction,
    cmp: IRInstruction,
  ): BinaryExpr | undefined {
    const index = this.insts.indexOf(consumer);
    const last = normalizeMnemonic(cmp.mnemonic ?? "");
    const floating = last === "fccmp";
    if (!floating && last !== "ccmp") return;
    let code = this.conditionCode(consumer);
    if (!code || floating && code !== "eq" && code !== "ne") return;
    const block = this.blocks?.get(consumer.addr);
    const range: [number, number] = [consumer.addr, consumer.endAddr];
    const terms: { pair: BinaryExpr; op: BinaryOperator }[] = [];
    const changed = new Set<string>();
    let negate = false;
    for (let i = index - 1; i >= 0; i--) {
      const inst = this.insts[i];
      if (
        inst.endAddr !== this.insts[i + 1].addr ||
        this.blocks &&
          (block === undefined || this.blocks.get(inst.addr) !== block) ||
        instructionHasStateBarrier(inst) || inst.unlifted?.length ||
        inst.isCall() || inst.isJump() || inst.isReturn()
      ) return;
      const name = normalizeMnemonic(inst.mnemonic ?? "");
      const first = inst.opcode === IROpcode.Cmp &&
        (floating ? name === "fcmp" : !name || name === "cmp");
      if (!first && name !== last) {
        if (
          floating || isConditionalCompare(inst) || !this.preservesFlags?.(inst)
        ) return;
        someRegisterWrite(inst, (name) => {
          changed.add(name);
          return false;
        });
        continue;
      }
      if (!terms.length && inst !== cmp) return;
      const [left, right, flags] = inst.operands;
      if (
        !(left instanceof IRRegister) ||
        !(right instanceof IRRegister || right instanceof IRConstant) ||
        [...changed].some((name) =>
          this.sameRegister(name, left.name) ||
          right instanceof IRRegister && this.sameRegister(name, right.name)
        )
      ) return;
      // MI/PL inspect N alone. Signed ordering also needs V, so a
      // subtraction that overflowed cannot use the generic sign aliases.
      const nzcv = first
        ? 0
        : flags instanceof IRConstant
        ? Number(flags.value)
        : NaN;
      const holds = this.nzcvSatisfies(nzcv, code);
      if (
        holds === undefined || !Number.isInteger(nzcv) || nzcv < 0 ||
        nzcv > 15 ||
        (left.size !== 32 && left.size !== 64) ||
        (right instanceof IRRegister && right.size !== left.size)
      ) return;
      const op = this.conditionOperator(code)!;
      const test = negate ? invertComparisonOperator(op)! : op;
      const pair = new BinaryExpr(
        range,
        test,
        this.mapOperandFn(left),
        this.mapOperandFn(right),
      );
      if (floating) pair.floatCompareBits = left.size;
      else if (test !== BinaryOperator.Eq && test !== BinaryOperator.Ne) {
        pair.integer = integerSemantics(
          left.size,
          /^(ge|gt|le|lt)$/.test(code),
        );
      }
      if (first) {
        let result = pair;
        for (const term of terms.reverse()) {
          result = new BinaryExpr(range, term.op, result, term.pair);
        }
        return result;
      }
      const guard = this.conditionCode(inst) ??
        this.trailingConditionCode(inst);
      if (!guard || floating && (guard !== "eq" || (nzcv & 4))) return;
      negate = holds !== negate;
      terms.push({
        pair,
        op: negate ? BinaryOperator.LogOr : BinaryOperator.LogAnd,
      });
      code = guard;
    }
  }

  /** Fallback for older r2 output without the opex.cc predicate. */
  private trailingConditionCode(inst: IRInstruction): string | undefined {
    const text = inst.disasm || inst.opcode;
    const last = text.split(",").pop()?.trim().toLowerCase();
    return last && this.conditionOperator(last) ? last : undefined;
  }

  /** Evaluate a condition code against a literal NZCV immediate. */
  private nzcvSatisfies(nzcv: number, code: string): boolean | undefined {
    const n = !!(nzcv & 8);
    const z = !!(nzcv & 4);
    const c = !!(nzcv & 2);
    const v = !!(nzcv & 1);
    switch (normalizeMnemonic(code)) {
      case "eq":
        return z;
      case "ne":
        return !z;
      case "hs":
      case "cs":
        return c;
      case "lo":
      case "cc":
        return !c;
      case "hi":
        return c && !z;
      case "ls":
        return !c || z;
      case "ge":
        return n === v;
      case "lt":
        return n !== v;
      case "gt":
        return !z && n === v;
      case "le":
        return z || n !== v;
      default:
        return undefined;
    }
  }

  /**
   * Operand pair whose subtraction set the flags: explicit cmp operands,
   * or the subtrahend/minuend of flag-setting arithmetic (arm64 subs).
   */
  private compareOperands(
    cmp: IRInstruction,
  ): [IROperand, IROperand] | undefined {
    if (cmp.opcode === IROpcode.Cmp) return flagComparison(cmp);
    if (!cmp.setsFlags || !(cmp.expr instanceof AssignExpression)) {
      return undefined;
    }
    const src = cmp.expr.src;
    if (!(src instanceof BinaryOpExpression)) return undefined;
    if (src.op === BinaryOperator.Sub) {
      const left = this.exprAsOperand(src.left);
      const right = this.exprAsOperand(src.right);
      return left !== undefined && right !== undefined
        ? [left, right]
        : undefined;
    }
    // Other flag-setting ALU ops (arm64 ands/adds/orrs, x86 and/or/test
    // via ESIL) compare their RESULT against zero.
    const dst = cmp.expr.dst;
    if (dst instanceof RegisterExpression) {
      return [dst.register, new IRConstant(0, dst.register.size || 64)];
    }
    return undefined;
  }

  private exprAsOperand(expr: unknown): IRRegister | IRConstant | undefined {
    if (expr instanceof RegisterExpression) return expr.register;
    if (expr instanceof ConstantExpression) return expr.constant;
    return undefined;
  }

  nearestCompareBefore(
    beforeIdx: number,
    scanLimit = 8,
  ): { inst: IRInstruction; idx: number } | undefined {
    for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - scanLimit); i--) {
      const inst = this.insts[i];
      if (!inst) continue;
      if (
        inst.opcode === IROpcode.Cmp ||
        isConditionalCompare(inst) ||
        this.compareOperands(inst) !== undefined
      ) {
        return { inst, idx: i };
      }
    }
    return undefined;
  }

  indexAtAddress(addr: number): number | undefined {
    const idx = this.insts.findIndex((inst) => inst.addr === addr);
    return idx >= 0 ? idx : undefined;
  }

  branchTarget(inst: IRInstruction): number | undefined {
    return branchTarget(inst);
  }

  fallthroughTarget(
    inst: IRInstruction,
    next: IRInstruction | undefined,
  ): number | undefined {
    return Number.isFinite(inst.fail) ? inst.fail : next?.addr;
  }

  /** Inverts a recovered comparison; `x < C` is spelled `x > C-1`. */
  static invertCondition(condition: BinaryExpr): BinaryExpr | undefined {
    const bound = condition.right;
    if (
      condition.op === BinaryOperator.Lt && bound instanceof ConstExpr &&
      typeof bound.value === "number" && !condition.integer &&
      !condition.floating
    ) {
      return new BinaryExpr(
        condition.addrRange,
        BinaryOperator.Gt,
        condition.left,
        new ConstExpr(bound.addrRange, bound.value - 1, bound.typeInfo),
        condition.typeInfo,
      );
    }
    return invertComparison(condition) as BinaryExpr | undefined;
  }

  conditionCode(inst: IRInstruction): string | undefined {
    if (inst.explicitPredicate) return undefined;
    if (inst.opcode === IROpcode.Cmov) return selectConditionCode(inst);
    const mnemonic = this.mnemonicCondition(inst.mnemonic);
    if (mnemonic) {
      return /^b(eq|ne|hi|ls|lo|hs|cc|cs|lt|le|gt|ge|mi|pl|vs|vc)$/.exec(
        mnemonic,
      )?.[1] ?? mnemonic;
    }
    const raw = inst.condCode;
    return typeof raw === "string" && raw.length > 0
      ? raw.toLowerCase()
      : undefined;
  }

  conditionOperator(code: string): BinaryOperator | undefined {
    return conditionCodeToOperator(code);
  }

  private mnemonicCondition(mnemonic?: string): string | undefined {
    if (!mnemonic) return undefined;
    const normalized = normalizeMnemonic(mnemonic);
    if (this.isDirectBranchCondition(normalized)) return normalized;
    if (this.conditionOperator(normalized)) return normalized;
    return undefined;
  }

  private directBranchCondition(branch: IRInstruction): BinaryExpr | undefined {
    const code = this.conditionCode(branch);
    if (!code) return undefined;
    const normalized = normalizeMnemonic(code);
    const dalvik = this.dalvikBranchCondition(branch, normalized);
    if (dalvik) return dalvik;
    const zeroTest = zeroBranchOperator(normalized);
    if (zeroTest) {
      const reg = branch.operands?.[0];
      if (!reg) return undefined;
      const materialized = this.materializedCondition(branch, reg);
      if (materialized) {
        return zeroTest === BinaryOperator.Ne
          ? materialized
          : invertComparison(materialized) as BinaryExpr | undefined;
      }
      return new BinaryExpr(
        [branch.addr, branch.endAddr],
        zeroTest,
        this.mapOperandFn(reg),
        new ConstExpr([branch.addr, branch.endAddr], 0),
      );
    }
    if (normalized === "tbz" || normalized === "tbnz") {
      const reg = branch.operands?.[0];
      const bit = Number(operandLiteral(branch.operands?.[1]));
      if (!reg || !Number.isInteger(bit) || bit < 0 || bit > 63) {
        return undefined;
      }
      const range: [number, number] = [branch.addr, branch.endAddr];
      if (bit === 0) {
        const materialized = this.materializedCondition(branch, reg);
        if (materialized) {
          return normalized === "tbnz"
            ? materialized
            : invertComparison(materialized) as BinaryExpr | undefined;
        }
      }
      const size = operandBits(reg);
      const width = size && size > 0 ? size : 64;
      // Testing the top bit is a sign test: render it as one.
      if (bit === width - 1) {
        const value = this.mapOperandFn(reg);
        const result = new BinaryExpr(
          range,
          normalized === "tbz" ? BinaryOperator.Ge : BinaryOperator.Lt,
          width === 32 && reg instanceof IRRegister && /^w\d+$/.test(reg.name)
            ? signedArmWord(value)
            : value,
          new ConstExpr(range, 0),
        );
        result.integer = integerSemantics(width, true);
        return result;
      }
      // 2^bit is only exact as a Number up to bit 52; use the shift form
      // beyond that.
      const tested = bit <= 52
        ? new BinaryExpr(
          range,
          BinaryOperator.And,
          this.mapOperandFn(reg),
          new ConstExpr(range, Math.pow(2, bit)),
        )
        : new BinaryExpr(
          range,
          BinaryOperator.And,
          new BinaryExpr(
            range,
            BinaryOperator.Shr,
            this.mapOperandFn(reg),
            new ConstExpr(range, bit),
          ),
          new ConstExpr(range, 1),
        );
      return new BinaryExpr(
        range,
        normalized === "tbz" ? BinaryOperator.Eq : BinaryOperator.Ne,
        tested,
        new ConstExpr(range, 0),
      );
    }
    return undefined;
  }

  /**
   * A zero or bit-0 test of a register that a `cset` (`cond ? 1 : 0`) just
   * materialized from the flags is that cset's comparison: clang -O0 spells
   * `i < count` as `subs; cset w8, ge; tbnz w8, 0, exit`. The register must
   * reach the branch untouched from the cset, and the cset's own flag setter
   * supplies the operands.
   */
  private materializedCondition(
    branch: IRInstruction,
    reg: IROperand | undefined,
  ): BinaryExpr | undefined {
    const name = operandName(reg);
    const branchIdx = this.insts.indexOf(branch);
    if (!name || branchIdx < 0) return undefined;
    for (let i = branchIdx - 1; i >= Math.max(0, branchIdx - 4); i--) {
      const inst = this.insts[i];
      if (
        !(inst?.expr instanceof AssignExpression) ||
        !(inst.expr.dst instanceof RegisterExpression) ||
        !this.sameRegister(inst.expr.dst.register.name, name)
      ) {
        continue;
      }
      const value = inst.expr.src;
      if (
        inst.opcode !== IROpcode.Cmov ||
        !(value instanceof ConditionalExpression) ||
        !this.isConstantOf(value.whenTrue, 1) ||
        !this.isConstantOf(value.whenFalse, 0)
      ) {
        return undefined;
      }
      return this.conditionForConsumer(i);
    }
    return undefined;
  }

  private isConstantOf(expr: unknown, value: number): boolean {
    return expr instanceof ConstantExpression &&
      Number(expr.constant?.value) === value;
  }

  /**
   * Dalvik `if-test vA, vB` and `if-testz vA` carry their compare inline.
   * A zero test of a register written by `cmp-long`/`cmpl-float`/... is the
   * ordering of that compare's two inputs.
   */
  private dalvikBranchCondition(
    branch: IRInstruction,
    normalized: string,
  ): BinaryExpr | undefined {
    const match = normalized.match(/^if-(eq|ne|lt|ge|gt|le)(z)?$/);
    if (!match) return undefined;
    const op = ({
      eq: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      lt: BinaryOperator.Lt,
      ge: BinaryOperator.Ge,
      gt: BinaryOperator.Gt,
      le: BinaryOperator.Le,
    } as Record<string, BinaryOperator>)[match[1]];
    const range: [number, number] = [branch.addr, branch.endAddr];
    const left = branch.operands?.[0];
    if (!left) return undefined;
    if (match[2] === "z") {
      const compared = this.dalvikCompareOperands(branch, left);
      if (compared) return new BinaryExpr(range, op, compared[0], compared[1]);
      return new BinaryExpr(
        range,
        op,
        this.mapOperandFn(left),
        new ConstExpr(range, 0),
      );
    }
    const right = branch.operands?.[1];
    if (!right) return undefined;
    return new BinaryExpr(
      range,
      op,
      this.mapOperandFn(left),
      this.mapOperandFn(right),
    );
  }

  private dalvikCompareOperands(
    branch: IRInstruction,
    tested: IROperand | undefined,
  ): [ExprNode, ExprNode] | undefined {
    const name = operandName(tested);
    if (!name) return undefined;
    const idx = this.insts.indexOf(branch);
    for (let i = idx - 1; i >= 0 && i >= idx - 6; i--) {
      const inst = this.insts[i];
      if (inst.isJump() || inst.isCall() || inst.isReturn()) return undefined;
      const expr = inst.expr;
      if (!(expr instanceof AssignExpression)) continue;
      const dst = expr.dst;
      if (!(dst instanceof RegisterExpression) || dst.register.name !== name) {
        continue;
      }
      const src = expr.src;
      if (
        src instanceof OpaqueValueExpression && src.tag === "cmp" &&
        src.operands.length === 2 &&
        src.operands.every((operand) => operand instanceof RegisterExpression)
      ) {
        // The compare exists only to feed this branch when nothing between
        // them reads or rewrites its result; its statement is then dead.
        if (i === idx - 1) inst.foldedInto = branch.addr;
        return [
          this.mapOperandFn(src.operands[0].register),
          this.mapOperandFn(src.operands[1].register),
        ];
      }
      return undefined;
    }
    return undefined;
  }

  private isDirectBranchCondition(code: string): boolean {
    return isCompareBranchMnemonic(code);
  }
}
