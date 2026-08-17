import { BinaryExpr, ConstExpr, ExprNode } from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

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
    const operands = this.compareOperands(cmp);
    if (!operands) return undefined;

    const code = this.conditionCode(consumer);
    const op = code ? this.conditionOperator(code) : undefined;
    if (!op) return undefined;

    return new BinaryExpr(
      [consumer.addr, consumer.endAddr],
      op,
      this.mapOperandFn(operands[0]),
      this.mapOperandFn(operands[1]),
    );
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
    if (
      !(src instanceof BinaryOpExpression) || src.op !== BinaryOperator.Sub
    ) {
      return undefined;
    }
    const left = this.exprAsOperand(src.left);
    const right = this.exprAsOperand(src.right);
    return left !== undefined && right !== undefined
      ? [left, right]
      : undefined;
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
      if (
        inst?.opcode === IROpcode.Cmp ||
        (inst && this.compareOperands(inst) !== undefined)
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
    const normalized = code.split(".").join("").toLowerCase();
    const opMap: Record<string, BinaryOperator> = {
      eq: BinaryOperator.Eq,
      z: BinaryOperator.Eq,
      je: BinaryOperator.Eq,
      jz: BinaryOperator.Eq,
      beq: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      nz: BinaryOperator.Ne,
      jne: BinaryOperator.Ne,
      jnz: BinaryOperator.Ne,
      bne: BinaryOperator.Ne,
      gt: BinaryOperator.Gt,
      jg: BinaryOperator.Gt,
      bgt: BinaryOperator.Gt,
      hi: BinaryOperator.Gt,
      ja: BinaryOperator.Gt,
      bhi: BinaryOperator.Gt,
      ge: BinaryOperator.Ge,
      jge: BinaryOperator.Ge,
      bge: BinaryOperator.Ge,
      hs: BinaryOperator.Ge,
      cs: BinaryOperator.Ge,
      jae: BinaryOperator.Ge,
      bhs: BinaryOperator.Ge,
      lt: BinaryOperator.Lt,
      jl: BinaryOperator.Lt,
      blt: BinaryOperator.Lt,
      lo: BinaryOperator.Lt,
      cc: BinaryOperator.Lt,
      jb: BinaryOperator.Lt,
      blo: BinaryOperator.Lt,
      le: BinaryOperator.Le,
      jle: BinaryOperator.Le,
      ble: BinaryOperator.Le,
      ls: BinaryOperator.Le,
      jbe: BinaryOperator.Le,
      bls: BinaryOperator.Le,
    };
    return opMap[normalized];
  }

  private mnemonicCondition(mnemonic?: string): string | undefined {
    if (!mnemonic) return undefined;
    const normalized = mnemonic.split(".").join("").toLowerCase();
    if (this.isDirectBranchCondition(normalized)) return normalized;
    return this.conditionOperator(normalized) ? normalized : undefined;
  }

  private directBranchCondition(branch: IRInstruction): BinaryExpr | undefined {
    const code = this.conditionCode(branch);
    if (!code) return undefined;
    const normalized = code.split(".").join("").toLowerCase();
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
      if (!reg || bit === undefined || bit < 0 || bit > 52) {
        return undefined;
      }
      const range: [number, number] = [branch.addr, branch.endAddr];
      const masked = new BinaryExpr(
        range,
        BinaryOperator.And,
        this.mapOperandFn(reg),
        new ConstExpr(range, Math.pow(2, bit)),
      );
      return new BinaryExpr(
        range,
        normalized === "tbz" ? BinaryOperator.Eq : BinaryOperator.Ne,
        masked,
        new ConstExpr(range, 0),
      );
    }
    return undefined;
  }

  private isDirectBranchCondition(code: string): boolean {
    return code === "cbz" || code === "cbnz" || code === "tbz" ||
      code === "tbnz";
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
