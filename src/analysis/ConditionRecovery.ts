import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
} from "../ast/HighLevelAST.ts";
import { invertCondition as invertComparison } from "../ast/Condition.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import {
  cmnThreshold,
  overflowExpression,
  signedArmWord,
} from "../semantics/ArmPredicates.ts";
export { overflowExpression };
import {
  conditionCodeToOperator,
  isCompareBranchMnemonic,
  normalizeMnemonic,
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
): BinaryExpr | undefined {
  if (code !== "vs" && code !== "vc") return undefined;
  const mnemonic = normalizeMnemonic(producer.mnemonic ?? "");
  const ops = producer.operands ?? [];
  const compare = mnemonic === "cmp" || mnemonic === "cmn";
  if (!compare && mnemonic !== "adds" && mnemonic !== "subs") return;
  const [a, b] = compare ? ops : ops.slice(1);
  if (!a || !b || ops.length !== (compare ? 2 : 3)) return undefined;
  if (!compare) {
    const name = (op: IROperand) =>
      "name" in op && typeof op.name === "string" ? op.name : "";
    const storage = (n: string) => n.replace(/^[wx](\d+)$/, "r$1");
    const dst = storage(name(ops[0]));
    if ([a, b].some((op) => name(op) && storage(name(op)) === dst)) return;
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

export class ConditionRecovery {
  constructor(
    private insts: IRInstruction[],
    private mapOperandFn: (op: IROperand) => ExprNode,
    private sameRegister: (a: string, b: string) => boolean = (a, b) => a === b,
  ) {}

  branchFactAt(branchIdx: number): BranchConditionFact | undefined {
    const branch = this.insts[branchIdx];
    if (branch?.opcode !== IROpcode.CJmp) return undefined;

    if (branch.branchPredicate) {
      return {
        branch,
        branchIdx,
        cmp: branch,
        cmpIdx: branchIdx,
        condition: new BinaryExpr(
          [branch.addr, branch.endAddr],
          BinaryOperator.Ne,
          this.mapOperandFn(branch.branchPredicate),
          new ConstExpr([branch.addr, branch.endAddr], 0),
        ),
        trueTarget: this.branchTarget(branch),
        falseTarget: this.fallthroughTarget(branch, this.insts[branchIdx + 1]),
      };
    }

    const sourceCondition = branch.sourceCondition ??
      (branch as any).cilCondition;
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
    // A guarded FP compare on its own does not describe the flags.
    if (cmp.mnemonic === "fccmp" || cmp.mnemonic === "fccmpe") return;
    if (this.isConditionalCompare(cmp)) {
      return this.conditionFromConditionalCompare(consumer, cmp);
    }
    const code = this.conditionCode(consumer);
    const range: [number, number] = [consumer.addr, consumer.endAddr];
    if (code === "vs" || code === "vc") {
      return overflowCondition(range, code, cmp, this.mapOperandFn);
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
      const lhs = operands[0];
      const bits = lhs instanceof IRRegister
        ? lhs.size
        : lhs instanceof MemoryExpression
        ? lhs.integer?.bits
        : undefined;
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
      const bits = (operands[0] as any)?.size ?? left.typeInfo?.size;
      if ([8, 16, 32, 64].includes(bits) && left.typeInfo?.signed !== false) {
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

  /**
   * In an AArch64 equality chain, each conditional compare tests Z and
   * clears it on a skipped comparison. The final Z tests every pair.
   * Require adjacent producers so all inputs are still live at the use.
   */
  adjacentEquality(
    index: number,
    blocks?: ReadonlyMap<number, number>,
  ): BinaryExpr | undefined {
    const consumer = this.insts[index];
    const last = this.insts[index - 1]?.mnemonic;
    if (!consumer || last !== "ccmp" && last !== "fccmp") return;
    const code = this.conditionCode(consumer);
    if (code !== "eq" && code !== "ne") return;
    const block = blocks?.get(consumer.addr);
    const floating = last === "fccmp";
    // The usual two-integer case already supports arbitrary conditions.
    if (!floating && this.insts[index - 2]?.mnemonic !== last) return;
    const range: [number, number] = [consumer.addr, consumer.endAddr];
    for (let i = index - 1; i >= 0; i--) {
      const inst = this.insts[i];
      if (
        inst.endAddr !== this.insts[i + 1].addr ||
        blocks && (block === undefined || blocks.get(inst.addr) !== block) ||
        instructionHasStateBarrier(inst) || inst.unlifted?.length
      ) return;
      if (inst.mnemonic === last) {
        const [left, right, flags] = inst.operands;
        if (
          !(left instanceof IRRegister) ||
          !(right instanceof IRRegister || right instanceof IRConstant) ||
          !(flags instanceof IRConstant)
        ) return;
        const nzcv = Number(flags.value);
        const guard = this.conditionCode(inst) ??
          this.trailingConditionCode(inst);
        if (
          guard !== "eq" || !Number.isInteger(nzcv) || nzcv < 0 || nzcv > 15 ||
          (nzcv & 4)
        ) return;
        continue;
      }
      if (
        inst.opcode !== IROpcode.Cmp ||
        inst.mnemonic !== (floating ? "fcmp" : "cmp")
      ) return;
      let condition = this.conditionFromConsumer(consumer, inst);
      if (!condition) return;
      for (let j = i + 1; j < index; j++) {
        const [left, right] = this.insts[j].operands;
        const pair = new BinaryExpr(
          range,
          code === "eq" ? BinaryOperator.Eq : BinaryOperator.Ne,
          this.mapOperandFn(left),
          this.mapOperandFn(right),
        );
        if (
          floating && left instanceof IRRegister &&
          (left.size === 32 || left.size === 64)
        ) {
          pair.floatCompareBits = left.size;
        }
        condition = new BinaryExpr(
          range,
          code === "eq" ? BinaryOperator.LogAnd : BinaryOperator.LogOr,
          condition,
          pair,
        );
      }
      return condition;
    }
  }

  /** arm64 ccmp/ccmn: how clang encodes short-circuit && and ||. */
  private isConditionalCompare(inst: IRInstruction): boolean {
    const m = normalizeMnemonic(inst.mnemonic || "");
    return m === "ccmp" || m === "ccmn" || m === "fccmp" || m === "fccmpe";
  }

  /**
   * `cmp A; ccmp B, C, #nzcv, cc1; <consumer cc2>` evaluates to
   * `(A cc1) ? (B cc2 C) : (nzcv satisfies cc2)`, i.e. a short-circuit
   * `(A cc1) && (B cc2 C)` when the immediate fails cc2 and
   * `!(A cc1) || (B cc2 C)` when it satisfies it.
   */
  private conditionFromConditionalCompare(
    consumer: IRInstruction,
    ccmp: IRInstruction,
  ): BinaryExpr | undefined {
    const ops = ccmp.operands;
    if (!ops || ops.length < 3) return undefined;
    const cc1 = this.conditionCode(ccmp) ?? this.trailingConditionCode(ccmp);
    const code2 = this.conditionCode(consumer);
    const op1 = cc1 ? this.conditionOperator(cc1) : undefined;
    const op2 = code2 ? this.conditionOperator(code2) : undefined;
    if (!op1 || !op2 || !code2) return undefined;

    const ccmpIdx = this.insts.indexOf(ccmp);
    if (ccmpIdx < 0) return undefined;
    const prev = this.nearestCompareBefore(ccmpIdx);
    if (!prev) return undefined;
    const prevOps = this.isConditionalCompare(prev.inst)
      ? undefined
      : this.compareOperands(prev.inst);
    if (!prevOps) return undefined;

    const nzcv = this.operandNumber(ops[2]);
    if (nzcv === undefined) return undefined;
    const immHolds = this.nzcvSatisfies(nzcv, code2);
    if (immHolds === undefined) return undefined;

    const range: [number, number] = [consumer.addr, consumer.endAddr];
    const first = new BinaryExpr(
      range,
      op1,
      this.mapOperandFn(prevOps[0]),
      this.mapOperandFn(prevOps[1]),
    );
    const second = new BinaryExpr(
      range,
      op2,
      this.mapOperandFn(ops[0]),
      this.mapOperandFn(ops[1]),
    );
    if (!immHolds) {
      return new BinaryExpr(range, BinaryOperator.LogAnd, first, second);
    }
    const notFirst = ConditionRecovery.invertCondition(first);
    if (!notFirst) return undefined;
    return new BinaryExpr(range, BinaryOperator.LogOr, notFirst, second);
  }

  /** Fallback for older r2 output without the opex.cc predicate. */
  private trailingConditionCode(inst: IRInstruction): string | undefined {
    const text = String((inst as any).disasm || (inst as any).opcode || "");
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
      case "mi":
        return n;
      case "pl":
        return !n;
      case "vs":
        return v;
      case "vc":
        return !v;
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
    if (cmp.opcode === IROpcode.Cmp) {
      if (!cmp.operands || cmp.operands.length < 2) return undefined;
      const [left, right] = cmp.operands;
      // x86 `test r, r` (and arm `tst r, r`) sets flags from `r & r`, i.e.
      // it compares r against zero; other operand pairs have AND semantics
      // this recovery cannot spell as a comparison.
      if (/^(?:test|tst)$/.test(normalizeMnemonic(cmp.mnemonic || ""))) {
        const same = this.operandName(left) !== undefined &&
          this.operandName(left) === this.operandName(right);
        if (same) return [left, new IRConstant(0, 64)];
        if (!(cmp.flagResult instanceof BinaryOpExpression)) return undefined;
      }
      if (
        cmp.flagResult instanceof BinaryOpExpression &&
        cmp.flagResult.op === BinaryOperator.Sub
      ) {
        return [
          this.exprAsOperand(cmp.flagResult.left) ?? cmp.flagResult.left,
          this.exprAsOperand(cmp.flagResult.right) ?? cmp.flagResult.right,
        ];
      }
      return [left, right];
    }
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
        this.isConditionalCompare(inst) ||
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
    const explicit = (inst as any).jump;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    const op = inst.operands?.[0];
    if (op instanceof IRConstant) return Number(op.value);
    return undefined;
  }

  fallthroughTarget(
    inst: IRInstruction,
    next: IRInstruction | undefined,
  ): number | undefined {
    const explicit = (inst as any).fail;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    return next?.addr;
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
    const mnemonic = this.mnemonicCondition(inst.mnemonic);
    if (mnemonic) {
      return /^b(eq|ne|hi|ls|lo|hs|cc|cs|lt|le|gt|ge|mi|pl|vs|vc)$/.exec(
        mnemonic,
      )?.[1] ?? mnemonic;
    }
    const raw = (inst as any).condCode ?? mnemonic;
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
    // x86 spells the predicate as a mnemonic suffix: cmovge, setne.
    const suffixed = normalized.match(/^(?:cmov|set)([a-z]{1,3})$/);
    return suffixed && this.conditionOperator(suffixed[1])
      ? suffixed[1]
      : undefined;
  }

  private directBranchCondition(branch: IRInstruction): BinaryExpr | undefined {
    const code = this.conditionCode(branch);
    if (!code) return undefined;
    const normalized = normalizeMnemonic(code);
    const dalvik = this.dalvikBranchCondition(branch, normalized);
    if (dalvik) return dalvik;
    if (normalized === "cbz" || normalized === "cbnz") {
      const reg = branch.operands?.[0];
      if (!reg) return undefined;
      const materialized = this.materializedCondition(branch, reg);
      if (materialized) {
        return normalized === "cbnz"
          ? materialized
          : invertComparison(materialized) as BinaryExpr | undefined;
      }
      return new BinaryExpr(
        [branch.addr, branch.endAddr],
        normalized === "cbz" ? BinaryOperator.Eq : BinaryOperator.Ne,
        this.mapOperandFn(reg),
        new ConstExpr([branch.addr, branch.endAddr], 0),
      );
    }
    if (normalized === "tbz" || normalized === "tbnz") {
      const reg = branch.operands?.[0];
      const bit = this.operandNumber(branch.operands?.[1]);
      if (!reg || bit === undefined || bit < 0 || bit > 63) {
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
      const width = typeof (reg as any).size === "number" &&
          (reg as any).size > 0
        ? (reg as any).size
        : 64;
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
    const name = this.operandName(reg);
    const branchIdx = this.insts.indexOf(branch);
    if (!name || branchIdx < 0) return undefined;
    for (let i = branchIdx - 1; i >= Math.max(0, branchIdx - 4); i--) {
      const inst = this.insts[i];
      if (
        !(inst?.expr instanceof AssignExpression) ||
        !(inst.expr.dst instanceof RegisterExpression) ||
        !this.sameWordRegister(inst.expr.dst.register.name, name)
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

  /** arm64 w8/x8 name one register; other names must match exactly. */
  private sameWordRegister(left: string, right: string): boolean {
    if (left === right) return true;
    const a = left.match(/^[wx](\d+)$/);
    const b = right.match(/^[wx](\d+)$/);
    return !!a && !!b && a[1] === b[1];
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
    const name = this.operandName(tested);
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
        if (i === idx - 1) (inst as any).foldedInto = branch.addr;
        return [
          this.mapOperandFn((src.operands[0] as RegisterExpression).register),
          this.mapOperandFn((src.operands[1] as RegisterExpression).register),
        ];
      }
      return undefined;
    }
    return undefined;
  }

  private isDirectBranchCondition(code: string): boolean {
    return isCompareBranchMnemonic(code);
  }

  private operandName(op: unknown): string | undefined {
    const name = (op as any)?.name;
    return typeof name === "string" ? name : undefined;
  }

  private operandNumber(op: unknown): number | undefined {
    if (op instanceof IRConstant) return Number(op.value);
    if (typeof (op as any)?.value === "number") return (op as any).value;
    if (typeof (op as any)?.constant?.value === "number") {
      return (op as any).constant.value;
    }
    return undefined;
  }
}
