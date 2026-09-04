import { BinaryExpr, ConstExpr, ExprNode } from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import {
  conditionCodeToOperator,
  isCompareBranchMnemonic,
  normalizeMnemonic,
} from "../arch/Instructions.ts";

export interface BranchConditionFact {
  branch: IRInstruction;
  branchIdx: number;
  cmp: IRInstruction;
  cmpIdx: number;
  condition: BinaryExpr;
  trueTarget?: number;
  falseTarget?: number;
}

export class ConditionRecovery {
  constructor(
    private insts: IRInstruction[],
    private mapOperandFn: (op: any) => ExprNode,
  ) {}

  branchFactAt(branchIdx: number): BranchConditionFact | undefined {
    const branch = this.insts[branchIdx];
    if (branch?.opcode !== IROpcode.CJmp) return undefined;

    const cilCondition = (branch as any).cilCondition;
    if (cilCondition instanceof BinaryExpr) {
      return {
        branch,
        branchIdx,
        cmp: branch,
        cmpIdx: branchIdx,
        condition: cilCondition,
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
    if (this.isConditionalCompare(cmp)) {
      return this.conditionFromConditionalCompare(consumer, cmp);
    }
    const code = this.conditionCode(consumer);
    const op = code ? this.conditionOperator(code) : undefined;
    if (!op) return undefined;

    const range: [number, number] = [consumer.addr, consumer.endAddr];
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
    const subOperands = this.resolvedSubtractionOperands(cmp);
    if (subOperands) {
      return new BinaryExpr(range, op, subOperands[0], subOperands[1]);
    }

    const operands = this.compareOperands(cmp);
    if (!operands) return undefined;

    return new BinaryExpr(
      range,
      op,
      this.mapOperandFn(operands[0]),
      this.mapOperandFn(operands[1]),
    );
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
        return this.mapOperandFn(value.memref);
      }
      if (value instanceof ConstantExpression) {
        return this.mapOperandFn(value.constant);
      }
      break;
    }
    return this.mapOperandFn(reg);
  }

  /** arm64 ccmp/ccmn: how clang encodes short-circuit && and ||. */
  private isConditionalCompare(inst: IRInstruction): boolean {
    const m = normalizeMnemonic(inst.mnemonic || "");
    return m === "ccmp" || m === "ccmn";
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
    const cc1 = this.trailingConditionCode(ccmp);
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
    const notFirst = this.invertCondition(first);
    if (!notFirst) return undefined;
    return new BinaryExpr(range, BinaryOperator.LogOr, notFirst, second);
  }

  /**
   * The ccmp condition is only present in disassembly text ("ccmp w0, 0,
   * 8, ne"); r2 emits no structured cond field for it, so this text read
   * is a documented fallback.
   */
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
  private compareOperands(cmp: IRInstruction): [any, any] | undefined {
    if (cmp.opcode === IROpcode.Cmp) {
      return cmp.operands && cmp.operands.length >= 2
        ? [cmp.operands[0], cmp.operands[1]]
        : undefined;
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

  private exprAsOperand(expr: unknown): any {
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

  invertCondition(condition: BinaryExpr): BinaryExpr | undefined {
    const adjusted = this.invertedOperatorAndRight(condition);
    if (!adjusted) return undefined;
    return new BinaryExpr(
      condition.addrRange,
      adjusted.op,
      condition.left,
      adjusted.right,
      condition.typeInfo,
    );
  }

  conditionCode(inst: IRInstruction): string | undefined {
    const mnemonic = this.mnemonicCondition(inst.mnemonic);
    if (mnemonic && this.isDirectBranchCondition(mnemonic)) return mnemonic;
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
    return this.conditionOperator(normalized) ? normalized : undefined;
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
      const width = typeof (reg as any).size === "number" &&
          (reg as any).size > 0
        ? (reg as any).size
        : 64;
      // Testing the top bit is a sign test: render it as one.
      if (bit === width - 1) {
        return new BinaryExpr(
          range,
          normalized === "tbz" ? BinaryOperator.Ge : BinaryOperator.Lt,
          this.mapOperandFn(reg),
          new ConstExpr(range, 0),
        );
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
    tested: any,
  ): [ExprNode, ExprNode] | undefined {
    const name = typeof tested?.name === "string" ? tested.name : undefined;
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

  private operandNumber(op: unknown): number | undefined {
    if (op instanceof IRConstant) return Number(op.value);
    if (typeof (op as any)?.value === "number") return (op as any).value;
    if (typeof (op as any)?.constant?.value === "number") {
      return (op as any).constant.value;
    }
    return undefined;
  }

  private invertedOperatorAndRight(
    condition: BinaryExpr,
  ): { op: BinaryOperator; right: ExprNode } | undefined {
    switch (condition.op) {
      case BinaryOperator.Eq:
        return { op: BinaryOperator.Ne, right: condition.right };
      case BinaryOperator.Ne:
        return { op: BinaryOperator.Eq, right: condition.right };
      case BinaryOperator.StrictEq:
        return { op: BinaryOperator.StrictNe, right: condition.right };
      case BinaryOperator.StrictNe:
        return { op: BinaryOperator.StrictEq, right: condition.right };
      case BinaryOperator.Le:
        return { op: BinaryOperator.Gt, right: condition.right };
      case BinaryOperator.Gt:
        return { op: BinaryOperator.Le, right: condition.right };
      case BinaryOperator.Ge:
        return { op: BinaryOperator.Lt, right: condition.right };
      case BinaryOperator.Lt: {
        const lowered = this.decrementConst(condition.right);
        return {
          op: lowered ? BinaryOperator.Gt : BinaryOperator.Ge,
          right: lowered ?? condition.right,
        };
      }
      default:
        return undefined;
    }
  }

  private decrementConst(expr: ExprNode): ConstExpr | undefined {
    if (!(expr instanceof ConstExpr) || typeof expr.value !== "number") {
      return undefined;
    }
    return new ConstExpr(expr.addrRange, expr.value - 1, expr.typeInfo);
  }
}
