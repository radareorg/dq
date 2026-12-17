// src/structurer/TernarySynthesizer.ts
// Extracted from Structurer.ts - handles synthesis of ternary initializers

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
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
import { typeInfoFromCType } from "../types/CTypeParser.ts";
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
  arch?: ArchModel;
  mapExprFn: (expr: IRExpression) => ExprNode;
  mapOperandFn: (op: IROperand) => ExprNode;
  getArgumentIndex?: (regName: string) => number;
  getArgumentName?: (index: number) => string | undefined;
  pointerSizeForRegister?: (regName: string) => number;
  localType?: (name: string) => TypeInfo | undefined;
}

interface RecoveredInitializer {
  expr: ConditionalExpr;
  consumedAddrs: Set<number>;
}

interface RegisterStore {
  index: number;
  register: string;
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
  private arch = ArchModel.fromRegisterProfile();

  consumedInstructionAddrs(): ReadonlySet<number> {
    return this.consumedAddrs;
  }

  /**
   * Create a VariableDeclNode with a ternary initializer
   */
  createTernaryDecl(
    varName: string,
    initializer: ConditionalExpr,
    storeRange: [number, number] = [0, 0],
  ): VariableDeclNode {
    const hasString = [initializer.whenTrue, initializer.whenFalse].some(
      (arm) => arm instanceof ConstExpr && typeof arm.value === "string",
    );
    const type = hasString
      ? typeInfoFromCType("char *")!
      : TypeInfo.pointer(TypeInfo.integer(8));
    return new VariableDeclNode(storeRange, varName, type, initializer);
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

    const slots = this.slotAnalyzer.collectSlots(insts, this.arch);
    if (!slots.size) return decls;
    const stores = this.indexRegisterStores(insts);
    for (const candidate of slots.values()) {
      const recovered = this.recoverInitializerForSlot(
        stores.get(candidate.key),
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
      decls.push(
        this.createTernaryDecl(baseName, recovered.expr, recovered.storeRange),
      );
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

    const slots = this.slotAnalyzer.collectSlots(insts, this.arch);
    if (!slots.size) return;
    const stores = this.indexRegisterStores(insts);
    for (const cand of slots.values()) {
      const recovered = this.recoverInitializerForSlot(
        stores.get(cand.key),
        insts,
        ctx,
      );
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
    const vd = stmts.find(
      (s): s is VariableDeclNode =>
        s instanceof VariableDeclNode && s.name === vname,
    );
    if (vd) vd.initializer = initializer;
    else stmts.unshift(this.createTernaryDecl(vname, initializer));
  }

  private recoverInitializerForSlot(
    store: RegisterStore | undefined,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): (RecoveredInitializer & { storeRange: [number, number] }) | undefined {
    // One arm of a nested branch can select a value while another arm
    // writes the same slot. A declaration there would hide the other writes.
    if (!store) return;
    const { index, register } = store;
    const initializer = this.recoverInitializerForRegister(
      register,
      index,
      insts,
      ctx,
    );
    if (!initializer) return;
    // This recovery creates pointer declarations. Leave arithmetic selects
    // to the normal instruction mapper so it can retain the result width.
    const { whenTrue, whenFalse } = initializer.expr;
    if (
      [whenTrue, whenFalse].every((arm) =>
        arm instanceof ConstExpr && typeof arm.value !== "string"
      )
    ) return;
    const { addr, endAddr } = insts[index];
    initializer.consumedAddrs.add(addr);
    return { ...initializer, storeRange: [addr, endAddr] };
  }

  private indexRegisterStores(
    insts: IRInstruction[],
  ): Map<string, RegisterStore | undefined> {
    const stores = new Map<string, RegisterStore | undefined>();
    for (let index = 0; index < insts.length; index++) {
      const inst = insts[index];
      const slot = stackStoreSlotFromInstruction(inst, this.arch);
      if (!slot) continue;
      const key = stackSlotKey(slot);
      if (
        stores.has(key) || this.hasStateBarrier(inst) ||
        !(inst.expr instanceof AssignExpression) ||
        !(inst.expr.src instanceof RegisterExpression) ||
        !inst.expr.src.register.name ||
        instructionExprs(inst).length !== 1
      ) {
        stores.set(key, undefined);
      } else {
        stores.set(key, { index, register: inst.expr.src.register.name });
      }
    }
    return stores;
  }

  private recoverInitializerForRegister(
    regName: string,
    storeIdx: number,
    insts: IRInstruction[],
    ctx: TernarySynthesisContext,
  ): RecoveredInitializer | undefined {
    for (let i = storeIdx - 1; i >= Math.max(0, storeIdx - 24); i--) {
      const inst = insts[i];
      if (this.hasStateBarrier(inst)) return undefined;
      if (inst.opcode !== IROpcode.Cmov) {
        // An ordinary definition may belong to one arm of a diamond. Only
        // that recovery path can prove it is part of a conditional value.
        if (this.writesRegister(inst, regName, ctx) || inst.isJump()) break;
        continue;
      }
      if (!this.writesRegister(inst, regName, ctx)) continue;
      if (!this.hasOnlyDestinationEffects(inst, regName)) return undefined;

      const parsed = this.cfSynthesizer.extractConditionalFromCsel(
        inst,
        i,
        insts,
        (expr) => this.mapValueExpr(expr, ctx),
        (op) => ctx.mapOperandFn(op),
      );
      // A nearer unsupported select (or a different-width view) still kills
      // the old value. Never fall back to an older select or diamond.
      if (!parsed || parsed.dst !== regName) return undefined;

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

  /** Consuming a select must not also discard any unrelated side effects. */
  private hasOnlyDestinationEffects(
    inst: IRInstruction,
    name: string,
  ): boolean {
    const pureValue = (expr: IRExpression): boolean => {
      if (
        expr instanceof ConstantExpression ||
        expr instanceof RegisterExpression || expr instanceof MemoryExpression
      ) return true;
      if (expr instanceof UnaryOpExpression) return pureValue(expr.operand);
      if (expr instanceof BinaryOpExpression) {
        return pureValue(expr.left) && pureValue(expr.right);
      }
      if (expr instanceof ConditionalExpression) {
        return pureValue(expr.condition) && pureValue(expr.whenTrue) &&
          pureValue(expr.whenFalse);
      }
      if (expr instanceof ConversionExpression) {
        return pureValue(expr.value) && (!expr.size || pureValue(expr.size));
      }
      if (expr instanceof OpaqueValueExpression) {
        return expr.operands.every(pureValue);
      }
      return false;
    };
    const destinationEffect = (expr: IRExpression): boolean => {
      if (expr instanceof ConditionalEffectExpression) {
        return pureValue(expr.condition) && expr.whenTrue.length === 1 &&
          expr.whenFalse.length <= 1 &&
          [...expr.whenTrue, ...expr.whenFalse].every(destinationEffect);
      }
      return expr instanceof AssignExpression &&
        expr.dst instanceof RegisterExpression &&
        expr.dst.register.name === name &&
        pureValue(expr.src);
    };
    const effects = instructionExprs(inst);
    return effects.length <= 1 && effects.every(destinationEffect);
  }

  private hasStateBarrier(inst: IRInstruction): boolean {
    const controlEffect = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return [...effect.whenTrue, ...effect.whenFalse].every(controlEffect);
      }
      return effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression &&
        this.arch.isProgramCounter(effect.dst.register.name);
    };
    return !!inst.unlifted?.length || instructionHasStateBarrier(inst) ||
      inst.opcode === IROpcode.Call || inst.opcode === IROpcode.Ret ||
      (inst.opcode === IROpcode.Invalid &&
        instructionExprs(inst).length === 0) ||
      (inst.opcode !== IROpcode.Cmov &&
        instructionExprs(inst).some((effect) =>
          effect instanceof ConditionalEffectExpression &&
          !(inst.opcode === IROpcode.CJmp && controlEffect(effect))
        ));
  }

  private writesRegister(
    inst: IRInstruction,
    name: string,
    ctx: TernarySynthesisContext,
  ): boolean {
    const arch = ctx.arch ?? this.arch;
    const writesEffect = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return [...effect.whenTrue, ...effect.whenFalse].some(writesEffect);
      }
      if (!(effect instanceof AssignExpression)) return false;
      const dst = effect.dst as unknown;
      const register = dst instanceof RegisterExpression
        ? dst.register
        : dst instanceof IRRegister
        ? dst
        : undefined;
      return !!register && arch.sameRegister(register.name, name);
    };
    const first = inst.operands[0];
    return instructionExprs(inst).some(writesEffect) ||
      (inst.opcode !== IROpcode.Cmp && !inst.isJump() &&
        first instanceof IRRegister && arch.sameRegister(first.name, name));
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

    // The first arm's jump identifies the shared tail. Definitions in that
    // tail are overwrites, not part of either conditional arm.
    const firstArm = Math.min(jumpIdx, failIdx);
    const secondArm = Math.max(jumpIdx, failIdx);
    const armJumpIdx = this.pathEndIndex(firstArm, secondArm, storeIdx, insts);
    const armJump = insts[armJumpIdx];
    if (armJump?.opcode !== IROpcode.Jmp) return undefined;
    const joinTarget = conditions.branchTarget(armJump);
    const joinIdx = joinTarget === undefined
      ? undefined
      : conditions.indexAtAddress(joinTarget);
    if (joinIdx === undefined || joinIdx < secondArm || joinIdx > storeIdx) {
      return undefined;
    }
    for (let i = joinIdx; i < storeIdx; i++) {
      if (
        this.hasStateBarrier(insts[i]) || insts[i].isJump() ||
        this.writesRegister(insts[i], regName, ctx)
      ) return undefined;
    }

    // A branch whose arms contain calls is genuine control flow (each arm has
    // side effects), not a pure conditional-value select. Folding it into a
    // ternary would strip the CJmp and flatten the if/else the calls belong
    // to, so leave the branch for the CFG structurer.
    for (let i = branch.branchIdx; i <= storeIdx && i < insts.length; i++) {
      if (this.hasStateBarrier(insts[i])) return undefined;
    }

    const taken = this.lastRegisterDefinitionInPath(
      regName,
      jumpIdx,
      failIdx,
      joinIdx,
      insts,
      ctx,
    );
    const fallthrough = this.lastRegisterDefinitionInPath(
      regName,
      failIdx,
      jumpIdx,
      joinIdx,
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
      if (!this.writesRegister(insts[i], regName, ctx)) continue;
      if (
        insts[i].opcode === IROpcode.Cmov ||
        instructionExprs(insts[i]).length !== 1
      ) return undefined;
      const assign = insts[i]?.expr;
      if (!(assign instanceof AssignExpression)) return undefined;
      const dst = assign.dst;
      if (
        dst instanceof RegisterExpression &&
        dst.register.name === regName
      ) {
        // A load through a just-reloaded pointer uses that local, not the
        // register whose definition is about to be consumed by the diamond.
        const ref = assign.src instanceof MemoryExpression
          ? assign.src.memref
          : undefined;
        if (ctx.localType && ref?.base?.name === regName && value) {
          const word = this.pointerSize(ref.base);
          if (
            !(value instanceof VarRefExpr) ||
            !ctx.localType(value.name)?.name.match(/\*\s*\*$/) ||
            ref.index || ref.offset % word !== 0 ||
            assign.src.integer?.bits !== word * 8 ||
            !consumedAddrs.has(insts[i - 1].addr)
          ) return undefined;
          value = new ArrayAccessExpr(
            [insts[i].addr, insts[i].endAddr],
            value,
            new ConstExpr([0, 0], ref.offset / word),
          );
        } else value = this.mapValueExpr(assign.src, ctx);
        consumedAddrs.add(insts[i].addr);
      } else return undefined;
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
    expr: IRExpression,
    ctx: TernarySynthesisContext,
  ): ExprNode {
    if (expr instanceof MemoryExpression) {
      const argvAccess = this.argvAccessFromMemory(expr.memref, ctx);
      if (argvAccess) return argvAccess;
    }
    if (
      expr instanceof ConstantExpression &&
      expr.constant.resolvedString
    ) {
      return new ConstExpr([0, 0], expr.constant.resolvedString);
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
      new ConstExpr([0, 0], ref.offset / wordSize),
    );
  }

  private pointerSize(reg: IRRegister): number {
    return reg.size > 0 ? Math.max(1, reg.size / 8) : 8;
  }
}
