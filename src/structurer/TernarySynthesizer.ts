// src/structurer/TernarySynthesizer.ts
// Extracted from Structurer.ts - handles synthesis of ternary initializers

import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.js";
import {
  ArrayAccessExpr,
  AstNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.js";
import { LocalVarMapper } from "./LocalVarMapper.js";
import { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.js";
import {
  stackSlotKey,
  StackSlotNameMap,
  stackStoreSlotFromInstruction,
} from "./StackSlot.js";

export interface TernarySynthesisContext {
  mapExprFn: (expr: any) => any;
  mapOperandFn: (op: any) => any;
  getArgumentIndex?: (regName: string) => number;
  getArgumentName?: (index: number) => string | undefined;
}

interface RecoveredInitializer {
  expr: ConditionalExpr;
  consumedAddrs: Set<number>;
}

/**
 * Synthesizes ternary initializers for variables that are conditionally
 * assigned through a structured conditional move or branch diamond.
 */
export class TernarySynthesizer {
  private log = new Logger("TernarySynthesizer");
  private slotAnalyzer = new SlotAnalyzer();
  private localVarMapper = new LocalVarMapper();
  private cfSynthesizer = new ControlFlowSynthesizer();
  private consumedAddrs = new Set<number>();

  consumedInstructionAddrs(): ReadonlySet<number> {
    return this.consumedAddrs;
  }

  /**
   * Create a VariableDeclNode with a ternary initializer
   */
  createTernaryDecl(
    varName: string,
    initializer: ConditionalExpr,
  ): VariableDeclNode {
    const t = TypeInfo.pointer(TypeInfo.integer(8));
    return new VariableDeclNode([0, 0], varName, t as any, initializer);
  }

  /**
   * Find and synthesize ternary initializers for stack slots
   * that have both a constant string and a load (conditional assignment pattern).
   * Returns array of VariableDeclNode to insert.
   */
  synthesizeFromSlots(
    insts: IRInstruction[],
    localVarMap: StackSlotNameMap,
    ctx: TernarySynthesisContext,
  ): VariableDeclNode[] {
    const decls: VariableDeclNode[] = [];
    this.consumedAddrs.clear();

    if (!this.cfSynthesizer.hasConditionalFlow(insts)) {
      return decls;
    }

    const slots = this.slotAnalyzer.collectSlots(insts);
    for (const candidate of slots.values()) {
      const recovered = this.recoverInitializerForSlot(
        candidate,
        insts,
        ctx,
      );
      if (!recovered) continue;

      const baseName = this.localVarMapper.generateUniqueName(
        localVarMap,
        "arg",
      );

      localVarMap.setFact(candidate.fact, baseName);

      this.log.debug(
        `Synthesizing ternary initializer for local ${baseName} from conditional value flow`,
      );
      this.consumedAddrs = new Set(recovered.consumedAddrs);
      decls.push(this.createTernaryDecl(baseName, recovered.expr));
      break;
    }

    return decls;
  }

  /**
   * Post-pass: update existing variable declaration with ternary initializer
   * if we find a suitable candidate slot.
   */
  updateDeclWithTernary(
    stmts: AstNode[],
    insts: IRInstruction[],
    localVarMap: StackSlotNameMap,
    ctx: TernarySynthesisContext,
  ): void {
    if (!this.cfSynthesizer.hasConditionalFlow(insts)) {
      return;
    }

    const slots = this.slotAnalyzer.collectSlots(insts);
    for (const cand of slots.values()) {
      const recovered = this.recoverInitializerForSlot(cand, insts, ctx);
      if (!recovered) continue;
      const vname = this.resolveVarName(cand, localVarMap);
      for (const addr of recovered.consumedAddrs) this.consumedAddrs.add(addr);
      this.ensureTernaryDecl(stmts, vname, recovered.expr);
      return;
    }
  }

  private resolveVarName(
    cand: SlotInfo,
    localVarMap: StackSlotNameMap,
  ): string {
    return localVarMap.getSlot(cand.fact.id) || "arg";
  }

  private ensureTernaryDecl(
    stmts: AstNode[],
    vname: string,
    initializer: ConditionalExpr,
  ): void {
    let vd = stmts.find(
      (s): s is VariableDeclNode =>
        s instanceof VariableDeclNode && s.name === vname,
    ) as VariableDeclNode | undefined;

    if (!vd) {
      const t = TypeInfo.pointer(TypeInfo.integer(8));
      vd = new VariableDeclNode([0, 0], vname, t as any, undefined);
      stmts.unshift(vd);
    }

    vd.initializer = initializer;
  }

  private recoverInitializerForSlot(
    cand: SlotInfo,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): RecoveredInitializer | undefined {
    for (let i = 0; i < insts.length; i++) {
      const store = this.stackStoreToSlot(insts[i], cand);
      if (!store) continue;
      const srcReg = store.src instanceof RegisterExpression
        ? store.src.register.name
        : undefined;
      if (!srcReg) continue;

      const initializer = this.recoverInitializerForRegister(
        srcReg,
        i,
        insts,
        ctx,
      );
      if (initializer) {
        initializer.consumedAddrs.add(insts[i].addr);
        return initializer;
      }
    }
    return undefined;
  }

  private stackStoreToSlot(
    inst: IRInstruction,
    cand: SlotInfo,
  ): AssignExpression | undefined {
    if (!(inst.expr instanceof AssignExpression)) return undefined;
    const slot = stackStoreSlotFromInstruction(inst);
    if (!slot || stackSlotKey(slot) !== cand.key) return undefined;
    return inst.expr;
  }

  private recoverInitializerForRegister(
    regName: string,
    storeIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): RecoveredInitializer | undefined {
    for (let i = storeIdx - 1; i >= Math.max(0, storeIdx - 24); i--) {
      const inst = insts[i];
      if (inst.opcode !== IROpcode.Cmov) continue;

      const parsed = this.cfSynthesizer.extractConditionalFromCsel(
        inst,
        i,
        insts,
        (expr) => this.mapValueExpr(expr, ctx),
        (op) => ctx.mapOperandFn(op),
      );
      if (!parsed || parsed.dst !== regName) continue;

      return {
        expr: new ConditionalExpr(
          parsed.expr.addrRange,
          parsed.expr.condition,
          parsed.expr.whenTrue,
          parsed.expr.whenFalse,
          parsed.expr.typeInfo,
        ),
        consumedAddrs: new Set([inst.addr]),
      };
    }

    return this.recoverInitializerFromBranchDiamond(
      regName,
      storeIdx,
      insts,
      ctx,
    );
  }

  private recoverInitializerFromBranchDiamond(
    regName: string,
    storeIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): RecoveredInitializer | undefined {
    const branch = this.findNearestConditionalBranch(storeIdx, insts);
    if (!branch) return undefined;

    const jumpIdx = this.indexAtAddress(insts, branch.jumpAddr);
    const failIdx = this.indexAtAddress(insts, branch.failAddr) ?? branch.idx +
        1;
    if (jumpIdx === undefined || failIdx >= storeIdx) return undefined;

    const taken = this.lastRegisterDefinitionInPath(
      regName,
      jumpIdx,
      failIdx,
      storeIdx,
      insts,
      ctx,
    );
    const fallthrough = this.lastRegisterDefinitionInPath(
      regName,
      failIdx,
      jumpIdx,
      storeIdx,
      insts,
      ctx,
    );
    if (!taken || !fallthrough) return undefined;

    const takenCond = this.branchCondition(branch.inst, branch.idx, insts, ctx);
    const fallthroughCond = takenCond
      ? this.invertCondition(takenCond)
      : undefined;
    if (!fallthroughCond) return undefined;

    return {
      expr: new ConditionalExpr(
        [branch.inst.addr, insts[storeIdx]?.endAddr ?? branch.inst.endAddr],
        fallthroughCond,
        fallthrough.value,
        taken.value,
      ),
      consumedAddrs: new Set([
        ...taken.consumedAddrs,
        ...fallthrough.consumedAddrs,
      ]),
    };
  }

  private findNearestConditionalBranch(
    beforeIdx: number,
    insts: IRInstruction[],
  ):
    | { inst: IRInstruction; idx: number; jumpAddr: number; failAddr: number }
    | undefined {
    for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - 64); i--) {
      const inst = insts[i];
      if (inst?.opcode !== IROpcode.CJmp) continue;
      const jumpAddr = this.branchTarget(inst);
      const failAddr = this.fallthroughTarget(inst, insts[i + 1]);
      if (jumpAddr === undefined || failAddr === undefined) continue;
      return { inst, idx: i, jumpAddr, failAddr };
    }
    return undefined;
  }

  private lastRegisterDefinitionInPath(
    regName: string,
    startIdx: number,
    otherPathIdx: number,
    storeIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): { value: ExprNode; consumedAddrs: Set<number> } | undefined {
    const endIdx = this.pathEndIndex(startIdx, otherPathIdx, storeIdx, insts);
    let value: ExprNode | undefined;
    const consumedAddrs = new Set<number>();
    for (let i = startIdx; i < endIdx; i++) {
      const assign = insts[i]?.expr;
      if (!(assign instanceof AssignExpression)) continue;
      const dst = assign.dst;
      if (
        dst instanceof RegisterExpression &&
        dst.register.name === regName
      ) {
        value = this.mapValueExpr(assign.src, ctx);
        consumedAddrs.add(insts[i].addr);
      }
    }
    return value ? { value, consumedAddrs } : undefined;
  }

  private pathEndIndex(
    startIdx: number,
    otherPathIdx: number,
    storeIdx: number,
    insts: IRInstruction[],
  ): number {
    const naturalEnd = otherPathIdx > startIdx
      ? Math.min(otherPathIdx, storeIdx)
      : storeIdx;
    for (let i = startIdx; i < naturalEnd; i++) {
      const inst = insts[i];
      if (inst?.opcode === IROpcode.Jmp || inst?.opcode === IROpcode.Ret) {
        return i;
      }
    }
    return naturalEnd;
  }

  private branchCondition(
    branch: IRInstruction,
    branchIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): BinaryExpr | undefined {
    const condCode = this.conditionCode(branch);
    const op = condCode ? this.conditionOperator(condCode) : undefined;
    if (!op) return undefined;

    const cmp = this.nearestCompare(branchIdx, insts);
    if (!cmp?.operands || cmp.operands.length < 2) return undefined;

    return new BinaryExpr(
      [branch.addr, branch.endAddr],
      op,
      ctx.mapOperandFn(cmp.operands[0]),
      ctx.mapOperandFn(cmp.operands[1]),
    );
  }

  private nearestCompare(
    beforeIdx: number,
    insts: IRInstruction[],
  ): IRInstruction | undefined {
    for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - 8); i--) {
      if (insts[i]?.opcode === IROpcode.Cmp) return insts[i];
    }
    return undefined;
  }

  private invertCondition(condition: BinaryExpr): BinaryExpr | undefined {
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

  private branchTarget(inst: IRInstruction): number | undefined {
    const explicit = (inst as any).jump;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    const op = inst.operands?.[0];
    if (op instanceof IRConstant) return Number(op.value);
    return undefined;
  }

  private fallthroughTarget(
    inst: IRInstruction,
    next: IRInstruction | undefined,
  ): number | undefined {
    const explicit = (inst as any).fail;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    return next?.addr;
  }

  private indexAtAddress(
    insts: IRInstruction[],
    addr: number,
  ): number | undefined {
    const idx = insts.findIndex((inst) => inst.addr === addr);
    return idx >= 0 ? idx : undefined;
  }

  private conditionCode(inst: IRInstruction): string | undefined {
    const raw = (inst as any).condCode;
    return typeof raw === "string" && raw.length > 0
      ? raw.toLowerCase()
      : undefined;
  }

  private conditionOperator(code: string): BinaryOperator | undefined {
    const opMap: Record<string, BinaryOperator> = {
      eq: BinaryOperator.Eq,
      z: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      nz: BinaryOperator.Ne,
      gt: BinaryOperator.Gt,
      ge: BinaryOperator.Ge,
      lt: BinaryOperator.Lt,
      le: BinaryOperator.Le,
      hi: BinaryOperator.Gt,
      hs: BinaryOperator.Ge,
      lo: BinaryOperator.Lt,
      ls: BinaryOperator.Le,
      cs: BinaryOperator.Ge,
      cc: BinaryOperator.Lt,
    };
    return opMap[code];
  }

  private mapValueExpr(
    expr: any,
    ctx: TernarySynthesisContext,
  ): ExprNode {
    if (expr instanceof MemoryExpression) {
      const argvAccess = this.argvAccessFromMemory(expr.memref, ctx);
      if (argvAccess) return argvAccess;
    }
    if (
      expr instanceof ConstantExpression &&
      (expr.constant as any).resolvedString
    ) {
      return new ConstExpr([0, 0], (expr.constant as any).resolvedString);
    }
    return ctx.mapExprFn(expr);
  }

  private argvAccessFromMemory(
    ref: IRMemoryRef,
    ctx: TernarySynthesisContext,
  ): ArrayAccessExpr | undefined {
    const base = ref.base;
    const baseName = base?.name;
    if (!baseName || ctx.getArgumentIndex?.(baseName) !== 1) return undefined;

    const wordSize = this.pointerSize(base);
    if (ref.offset <= 0 || ref.offset % wordSize !== 0) return undefined;

    return new ArrayAccessExpr(
      [0, 0],
      new VarRefExpr([0, 0], ctx.getArgumentName?.(1) || "argv"),
      new ConstExpr([0, 0], (ref.offset / wordSize) as any),
    );
  }

  private pointerSize(reg: IRRegister): number {
    return reg.size > 0 ? Math.max(1, reg.size / 8) : 8;
  }
}
