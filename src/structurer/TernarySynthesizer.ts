// src/structurer/TernarySynthesizer.ts
// Extracted from Structurer.ts - handles synthesis of ternary initializers

import {
  AssignExpression,
  ConstantExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import {
  ArrayAccessExpr,
  AstNode,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { Logger } from "../utils/Logger.ts";
import { ConditionRecovery } from "../analysis/ConditionRecovery.ts";
import { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.ts";
import { LocalVarMapper } from "./LocalVarMapper.ts";
import { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.ts";
import {
  stackSlotKey,
  StackSlotNameMap,
  stackStoreSlotFromInstruction,
} from "./StackSlot.ts";

export interface TernarySynthesisContext {
  mapExprFn: (expr: any) => any;
  mapOperandFn: (op: any) => any;
  getArgumentIndex?: (regName: string) => number;
  getArgumentName?: (index: number) => string | undefined;
  pointerSizeForRegister?: (regName: string) => number;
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
    const branch = this.findNearestConditionalBranch(storeIdx, insts, ctx);
    if (!branch) return undefined;

    const conditions = new ConditionRecovery(
      insts,
      (op) => ctx.mapOperandFn(op),
    );
    const jumpIdx = branch.trueTarget === undefined
      ? undefined
      : conditions.indexAtAddress(branch.trueTarget);
    const failIdx = branch.falseTarget === undefined
      ? branch.branchIdx + 1
      : conditions.indexAtAddress(branch.falseTarget) ?? branch.branchIdx + 1;
    if (jumpIdx === undefined || failIdx >= storeIdx) return undefined;

    // A branch whose arms contain calls is genuine control flow (each arm has
    // side effects), not a pure conditional-value select. Folding it into a
    // ternary would strip the CJmp and flatten the if/else the calls belong
    // to, so leave the branch for the CFG structurer.
    for (let i = branch.branchIdx; i <= storeIdx && i < insts.length; i++) {
      if (insts[i]?.opcode === IROpcode.Call) return undefined;
    }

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

    const fallthroughCond = ConditionRecovery.invertCondition(branch.condition);
    if (!fallthroughCond) return undefined;

    // The whole diamond is folded into the conditional expression: the
    // branch and the join jump have no residual effect, so consume them too.
    const controlAddrs = new Set<number>([branch.branch.addr]);
    for (let i = failIdx; i < storeIdx; i++) {
      if (insts[i]?.opcode === IROpcode.Jmp) {
        controlAddrs.add(insts[i].addr);
        break;
      }
    }

    return {
      expr: new ConditionalExpr(
        [branch.branch.addr, insts[storeIdx]?.endAddr ?? branch.branch.endAddr],
        fallthroughCond,
        fallthrough.value,
        taken.value,
      ),
      consumedAddrs: new Set([
        ...taken.consumedAddrs,
        ...fallthrough.consumedAddrs,
        ...controlAddrs,
      ]),
    };
  }

  private findNearestConditionalBranch(
    beforeIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ) {
    return new ConditionRecovery(insts, (op) => ctx.mapOperandFn(op))
      .nearestBranchFactBefore(beforeIdx);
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

    const wordSize = ctx.pointerSizeForRegister?.(base.name) ??
      this.pointerSize(base);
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
