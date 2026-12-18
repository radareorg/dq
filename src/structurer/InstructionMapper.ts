import { isInlineSyscall } from "../arch/Syscalls.ts";
// src/structurer/InstructionMapper.ts
// Extracted from Structurer.ts - handles mapping IR instructions to AST statements

import { arcOperandRegister } from "../semantics/RuntimeSymbol.ts";
import { fortifiedCall } from "../semantics/Fortify.ts";
import { isGoPanicHelper } from "../semantics/Go.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
  UnknownValueExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import { TypeInfo } from "../ir/IR.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  AddrRange,
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  ThrowNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { truncateInteger } from "../ast/Integer.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { cmnThreshold } from "../semantics/ArmPredicates.ts";
import { parseCTypeShape, typeInfoFromCType } from "../types/CTypeParser.ts";
import { Logger } from "../utils/Logger.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { allocationSignature } from "../analysis/AllocationWrapper.ts";
import { swiftNameFromMangled } from "../semantics/SwiftMangling.ts";
import {
  conditionCodeToOperator,
  isCallMnemonic,
  isLeaMnemonic,
  zeroesWithSelfOperands,
} from "../arch/Instructions.ts";
import {
  containsCall,
  replaceVariableReads,
  someAst,
  variableReadNames,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import { ExprMapper } from "./ExprMapper.ts";
import { CallArgRecovery } from "./CallArgRecovery.ts";
import { CallSiteFact } from "./CallSiteFact.ts";
import {
  type BranchConditionFact,
  ConditionRecovery,
  floatComparison,
  overflowCondition,
} from "../analysis/ConditionRecovery.ts";
import { isObjectiveCMessageSend } from "../semantics/ObjectiveCMessage.ts";
import {
  coreFoundationCallInfo,
  coreFoundationTypeInfo,
} from "../semantics/CoreFoundation.ts";
import { jniDispatchCallInfo, jniTypeInfo } from "../semantics/JNI.ts";
import {
  javaSourceType,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import {
  csharpSourceType,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";
import {
  functionParameterForRegister,
  type LocatedFunctionParameter,
} from "../analysis/FunctionParameterStorage.ts";
import {
  linuxSocketcall,
  linuxSyscallParameterTypes,
  syscallConstant,
} from "../semantics/LinuxSyscalls.ts";
import { mapHermesInstruction } from "../semantics/Hermes.ts";
import { exactInteger, foldIntegerBinary } from "../ir/ConstantFolding.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";
import { recoverStackArguments } from "../analysis/StackArguments.ts";
import {
  dalvikStoreTarget,
  dalvikTypeInfo,
  isDalvikStore,
  parseDalvikOp,
} from "../semantics/Dalvik.ts";

/**
 * Context for instruction mapping
 */
export interface InstructionMapperContext {
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  instructionBlocks?: ReadonlyMap<number, number>;
  basicBlocks?: ReadonlyMap<number, IRBasicBlock>;
  argSnapshots?: ReadonlyMap<number, Snapshot>;
  exprMapper: ExprMapper;
  callArgRecovery: CallArgRecovery;
  callSiteFacts?: Map<number, CallSiteFact>;
  currentFunctionParams?: Array<LocatedFunctionParameter<TypeInfo>>;
  /** ABI storage carrying this function's scalar return value. */
  currentFunctionReturnStorage?: string;
  /**
   * The signature authoritatively returns nothing (a Swift `() -> ()`
   * closure, an exact r2 prototype), so a return carries no value and the
   * last write to the result register is not a return value.
   */
  currentFunctionReturnsVoid?: boolean;
  /** Optional source VM selecting bytecode-specific lifting semantics. */
  javascriptVm?: string;
  /** Whether VM suspension points represent JavaScript await expressions. */
  isAsyncFunction?: boolean;
  /** Optional language ABI combiner for values returned across registers. */
  multiRegisterReturn?: {
    registerCount: number;
    combine: (parts: readonly ExprNode[]) => ExprNode | undefined;
  };
}

/**
 * Producers chained through in-place updates of the returned register
 * (`add x0, x0, x1` repeated) resolve one recursion level each; long chains
 * in optimized Swift overflow the small QuickJS stack.
 */
const MAX_IN_PLACE_CHAIN = 16;

/**
 * Maps IR instructions to AST statement nodes.
 */
export class InstructionMapper {
  private log = new Logger("InstructionMapper");
  private inPlaceDepth = 0;
  private ctx: InstructionMapperContext;

  constructor(ctx: InstructionMapperContext) {
    this.ctx = ctx;
  }

  updateContext(ctx: Partial<InstructionMapperContext>): void {
    Object.assign(this.ctx, ctx);
  }

  /**
   * Map a single IRInstruction to an AST statement
   */
  /**
   * Map one IRInstruction to a list of AST statements. Multi-assignment
   * instructions (e.g. arm64 ldp/stp carrying several effect expressions)
   * yield one statement per assignment, in program order.
   */
  mapInstructionStmts(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ): AstNode[] {
    if (inst.sourceStatement) {
      return inst.sourceStatement instanceof BlockNode
        ? inst.sourceStatement.statements
        : [inst.sourceStatement];
    }
    const cilStatement = (inst as any).cilStatement;
    if (cilStatement) return [cilStatement];
    if ((inst as any).cilSkip === true) return [];
    if ((inst as any).foldedInto !== undefined) return [];
    // Retain the actual dispatch until a switch successfully consumes it.
    // A table alone does not establish a structured region or a selector.
    if (bb?.switchOp?.addr === inst.addr && inst.opcode === IROpcode.Jmp) {
      this.ctx.exprMapper.updateContext({ currentInstruction: inst });
      const range: AddrRange = [inst.addr, inst.endAddr];
      const reg = inst.operands[0];
      const target = inst.expr instanceof AssignExpression
        ? inst.expr.src
        : reg instanceof IRRegister
        ? new RegisterExpression(reg)
        : new UnknownValueExpression("switch target", inst.addr);
      const branch = this.ctx.exprMapper.mapExpr(
        new SystemEffectExpression(
          "control",
          "indirect-jump",
          "all",
          [target],
        ),
      );
      if (branch instanceof CallExpr) {
        const targets = new Set(bb.switchOp.cases.map((c) => c.jump));
        if (bb.switchOp.defaultAddr !== undefined) {
          targets.add(bb.switchOp.defaultAddr);
        }
        branch.branchTargets = [...targets];
      }
      const effects = instructionExprs(inst).filter((effect) =>
        effect !== inst.expr || effect instanceof UnknownEffectExpression
      );
      return [
        ...effects.map((effect) => this.mapEffect(inst, range, effect)),
        new ExprStmtNode(range, branch),
      ];
    }

    if (instructionHasStateBarrier(inst)) {
      this.ctx.exprMapper.updateContext({ currentInstruction: inst });
      if (instructionExprs(inst).length === 1) {
        const statement = this.mapInstruction(inst, bb, idx);
        return statement ? [statement] : [];
      }
      return instructionExprs(inst).map((effect) =>
        this.mapEffect(inst, [inst.addr, inst.endAddr], effect)
      );
    }
    const exprs = inst.exprs;
    // A bit-test branch can also update an architectural flag. Emit those
    // unconditional effects before its transfer, on both successor paths.
    if (
      inst.opcode === IROpcode.CJmp && exprs && exprs.length > 1 &&
      inst.expr instanceof ConditionalEffectExpression &&
      exprs.at(-1) === inst.expr &&
      exprs.slice(0, -1).every((effect) =>
        effect instanceof AssignExpression &&
        (!(effect.dst instanceof RegisterExpression) ||
          !this.isProgramCounter(effect.dst.register.name))
      )
    ) {
      this.ctx.exprMapper.updateContext({ currentInstruction: inst });
      const prefix = exprs.slice(0, -1).map((effect) =>
        this.mapEffect(inst, [inst.addr, inst.endAddr], effect)
      );
      const branch = this.mapInstruction(inst, bb, idx);
      return branch ? [...prefix, branch] : prefix;
    }
    const isPlainMulti = exprs && exprs.length > 1 &&
      !inst.isReturn() && !inst.isCall() && !inst.isJump() &&
      inst.opcode !== IROpcode.Call && inst.opcode !== IROpcode.Cmov;
    if (isPlainMulti) {
      this.ctx.exprMapper.updateContext({ currentInstruction: inst });
      const range: AddrRange = [inst.addr, inst.endAddr];
      const out: Array<
        | ExprStmtNode
        | AssignmentNode
        | ReturnNode
        | ThrowNode
        | GotoNode
        | IfNode
      > = [];
      for (const e of exprs) {
        out.push(this.mapEffect(inst, range, e));
      }
      if (out.length > 0) return out;
    }
    const stmt = this.mapInstruction(inst, bb, idx);
    return stmt ? [stmt] : [];
  }

  mapInstruction(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ):
    | ExprStmtNode
    | AssignmentNode
    | ReturnNode
    | ThrowNode
    | GotoNode
    | IfNode
    | undefined {
    this.ctx.exprMapper.updateContext({ currentInstruction: inst });
    const range: AddrRange = [inst.addr, inst.endAddr];
    if (inst.expr instanceof SystemEffectExpression) {
      if (
        inst.expr.operation === "indirect-jump" && inst.forwardsEntryArguments
      ) {
        const tailCall = this.tryMapTailCall(inst, range);
        if (tailCall) return tailCall;
      }
      return this.mapEffect(inst, range, inst.expr);
    }
    // Failed lifting quarantines the instruction's entire semantics. Its
    // opcode must not turn that barrier into a successful call or return.
    if (inst.expr instanceof UnknownEffectExpression) {
      // Syscalls have an explicit semantic adapter independent of ESIL's
      // unsupported trap token. Prefer that complete lift when available.
      if (this.isSyscallInstruction(inst)) {
        const syscall = this.mapSyscall(inst, range);
        if (syscall) return syscall;
      }
      return this.mapEffect(inst, range, inst.expr);
    }

    if (this.ctx.javascriptVm === "hermes") {
      const hermes = mapHermesInstruction(inst, {
        r2: this.ctx.r2,
        instructions: this.ctx.currentInsts,
        parameterNames: this.ctx.currentFunctionParams?.map((param) =>
          param.name
        ),
        stringByteLength: (inst as any).ptrsize,
        isAsyncFunction: this.ctx.isAsyncFunction,
      });
      if (hermes === null) return undefined;
      if (hermes) return hermes;
    }

    // Return instruction
    if (inst.isReturn()) {
      if (inst.sourceReturn) return new ReturnNode(range, inst.sourceReturn);
      const dalvikReturn = this.mapDalvikReturn(inst, range);
      if (dalvikReturn) return dalvikReturn;
      const retExpr = (inst as any).cilReturn === true
        ? (inst as any).cilReturnValue
        : this.ctx.currentFunctionReturnsVoid
        ? undefined
        : this.findReturnExpr(bb, idx);
      return new ReturnNode(range, retExpr);
    }

    const dalvik = this.mapDalvikInstruction(inst, range, bb, idx);
    if (dalvik === null) return undefined;
    if (dalvik) return dalvik;

    // Inline syscall/trap: recover the syscall number and arguments into an
    // idiomatic call instead of leaving raw `int`/`svc`/`syscall` semantics.
    if (this.isSyscallInstruction(inst)) {
      const syscall = this.mapSyscall(inst, range);
      if (syscall) return syscall;
    }

    // Managed branches consume their condition from the operand stack.
    const condition = inst.sourceCondition ?? (inst as any).cilCondition;
    if (
      inst.opcode === IROpcode.CJmp && condition instanceof BinaryExpr &&
      typeof inst.jump === "number" && Number.isFinite(inst.jump)
    ) {
      const gotoNode = new GotoNode(range, inst.jump);
      return new IfNode(range, condition, new BlockNode(range, [gotoNode]));
    }

    // Direct call
    if (inst.opcode === IROpcode.Call) {
      const folded = this.mapDalvikInvoke(inst, range, bb, idx);
      if (folded) return folded;
      return this.mapDirectCall(inst, range);
    }

    // Conditional move (csel)
    if (inst.opcode === IROpcode.Cmov) {
      const result = this.mapConditionalMove(inst, range);
      if (result) return result;
    }

    if (inst.expr instanceof ConditionalEffectExpression) {
      if (this.isConditionalStatusEffect(inst.expr)) return undefined;
      // Program-counter effects are the branch terminator. Keep both arms in
      // machine IR, while feeding one transfer through the established CFG
      // condition-recovery path; the complementary edge already lives in the
      // CFG. Rendering the raw ESIL condition here would duplicate the branch
      // and keep low-level flag assignments artificially live.
      const branch = this.conditionalBranchAssignment(inst.expr);
      if (branch) {
        const mapped = this.mapAssignment(inst, range, branch);
        if (mapped instanceof IfNode) return mapped;
      }
      return this.mapConditionalEffect(inst, range, inst.expr);
    }

    // Assignment (may be PC-assign call)
    if (inst.expr instanceof AssignExpression) {
      return this.mapAssignment(inst, range);
    }

    // Call via isCall()
    if (inst.isCall()) {
      return this.mapCallInstruction(inst, range);
    }

    // Fallback: wrap expression as statement
    if (inst.expr) {
      return new ExprStmtNode(range, this.ctx.exprMapper.mapExpr(inst.expr));
    }

    return undefined;
  }

  private mapEffect(
    inst: IRInstruction,
    range: AddrRange,
    effect: IRExpression,
  ): ExprStmtNode | AssignmentNode | ReturnNode | GotoNode | IfNode {
    if (effect instanceof ConditionalEffectExpression) {
      return this.mapConditionalEffect(inst, range, effect);
    }
    if (effect instanceof AssignExpression) {
      const dst = effect.dst;
      if (
        dst instanceof RegisterExpression &&
        this.isProgramCounter(dst.register.name)
      ) {
        const target = this.constantJumpTarget(effect.src);
        if (target !== undefined) return new GotoNode(range, target);
      }
      return this.mapAssignment(inst, range, effect);
    }
    return new ExprStmtNode(range, this.ctx.exprMapper.mapExpr(effect));
  }

  /** True for DEX input; cached from the loader-reported language. */
  private isDalvik(): boolean {
    if (this.dalvik === undefined) {
      this.dalvik = (this.ctx.r2 as any)?.getBinLang?.() === "dalvik";
    }
    return this.dalvik;
  }
  private dalvik?: boolean;

  /** The instruction laid out right after `inst`, if any. */
  private nextInstruction(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ): IRInstruction | undefined {
    if (bb && typeof idx === "number" && bb.instructions[idx] === inst) {
      const next = bb.instructions[idx + 1];
      if (next) return next;
    }
    const flat = this.ctx.currentInsts.indexOf(inst);
    return flat >= 0 ? this.ctx.currentInsts[flat + 1] : undefined;
  }

  /**
   * Dalvik `return vN`: the value is named by the instruction itself, so no
   * ABI register scan is needed (and none would work, since `result` is only
   * written by the return instruction).
   */
  private mapDalvikReturn(
    inst: IRInstruction,
    range: AddrRange,
  ): ReturnNode | undefined {
    if (!this.isDalvik()) return undefined;
    const op = parseDalvikOp((inst as any).disasm);
    if (op?.kind !== "return") return undefined;
    if (!op.value) return new ReturnNode(range);
    return new ReturnNode(range, new VarRefExpr(range, op.value));
  }

  /**
   * Dalvik invoke followed by `move-result*`: the pair is one source-level
   * assignment. Folding here keeps the machine `result` register out of the
   * AST instead of relying on later temporary coalescing.
   */
  private mapDalvikInvoke(
    inst: IRInstruction,
    range: AddrRange,
    bb?: IRBasicBlock,
    idx?: number,
  ): AssignmentNode | undefined {
    if (!this.isDalvik()) return undefined;
    const next = this.nextInstruction(inst, bb, idx);
    const moveResult = next ? parseDalvikOp((next as any).disasm) : undefined;
    if (moveResult?.kind !== "move-result") return undefined;
    const call = this.mapCallExpr(inst, range);
    (next as any).foldedInto = inst.addr;
    const target = new VarRefExpr(range, moveResult.dst, call.typeInfo);
    (target as any).javaType = (call as any).javaType;
    return new AssignmentNode(range, target, call);
  }

  /**
   * Source-level Dalvik statements with no ESIL counterpart: exception
   * flow, monitors, stores through descriptors, and array literals whose
   * value lands in the following `move-result-object`. Loads, allocations
   * and constants are opaque IR values and take the ordinary assignment
   * path through ExprMapper.
   */
  private mapDalvikInstruction(
    inst: IRInstruction,
    range: AddrRange,
    bb?: IRBasicBlock,
    idx?: number,
  ):
    | AssignmentNode
    | ExprStmtNode
    | ThrowNode
    | null
    | undefined {
    if (!this.isDalvik()) return undefined;
    const op = parseDalvikOp((inst as any).disasm);
    if (!op) return undefined;

    if (op.kind === "cmp") {
      // `cmp-long v0, a, b; if-lez v0` is one source comparison; the branch
      // condition is recovered from the compare's inputs, so the compare
      // statement itself must not survive as a dead temporary.
      const next = this.nextInstruction(inst, bb, idx);
      const tested = String((next as any)?.disasm || "").match(
        /^if-(?:eq|ne|lt|ge|gt|le)z\s+([vp]\d+)/i,
      )?.[1];
      if (next && tested === op.dst) {
        (inst as any).foldedInto = next.addr;
        return null;
      }
    }

    if (op.kind === "throw") {
      return new ThrowNode(range, new VarRefExpr(range, op.value));
    }
    if (op.kind === "move-exception") {
      // ExceptionSynthesizer binds the catch parameter from this marker.
      return new AssignmentNode(
        range,
        new VarRefExpr(range, op.dst),
        new VarRefExpr(range, "__exception"),
      );
    }
    if (op.kind === "monitor") {
      return new ExprStmtNode(
        range,
        new CallExpr(
          range,
          op.enter ? "__monitor_enter" : "__monitor_exit",
          [new VarRefExpr(range, op.reg)],
        ),
      );
    }
    if (op.kind === "check-cast") {
      const type = dalvikTypeInfo(op.type);
      const value = new VarRefExpr(range, op.reg, type);
      const cast = new CastExpr(range, { name: type.name } as any, value);
      (cast as any).javaType = type.name;
      cast.typeInfo = type;
      return new AssignmentNode(range, value, cast);
    }

    const expr = inst.expr;
    if (expr instanceof OpaqueValueExpression && isDalvikStore(expr)) {
      const store = dalvikStoreTarget(
        expr,
        this.ctx.exprMapper.dalvikAstContext(range),
      );
      if (store) return new AssignmentNode(range, store.target, store.value);
    }

    if (op.kind === "filled-new-array" && expr instanceof AssignExpression) {
      const next = this.nextInstruction(inst, bb, idx);
      const moveResult = next ? parseDalvikOp((next as any).disasm) : undefined;
      if (moveResult?.kind === "move-result") {
        (next as any).foldedInto = inst.addr;
        const literal = this.ctx.exprMapper.mapExpr(expr.src);
        const target = new VarRefExpr(range, moveResult.dst, literal.typeInfo);
        (target as any).javaType = (literal as any).javaType;
        return new AssignmentNode(range, target, literal);
      }
    }

    return undefined;
  }

  private mapConditionalEffect(
    inst: IRInstruction,
    range: AddrRange,
    effect: ConditionalEffectExpression,
  ): IfNode {
    const thenStatements = effect.whenTrue.map((branchEffect) =>
      this.mapEffect(inst, range, branchEffect)
    );
    const elseStatements = effect.whenFalse.map((branchEffect) =>
      this.mapEffect(inst, range, branchEffect)
    );
    return new IfNode(
      range,
      this.ctx.exprMapper.mapExpr(effect.condition),
      new BlockNode(range, thenStatements),
      elseStatements.length > 0
        ? new BlockNode(range, elseStatements)
        : undefined,
    );
  }

  private conditionalBranchAssignment(
    effect: ConditionalEffectExpression,
  ): AssignExpression | undefined {
    const branchEffects = [...effect.whenTrue, ...effect.whenFalse];
    if (branchEffects.length === 0) return undefined;
    const allProgramCounterWrites = branchEffects.every((branchEffect) => {
      if (!(branchEffect instanceof AssignExpression)) return false;
      const dst = branchEffect.dst;
      return dst instanceof RegisterExpression &&
        this.isProgramCounter(dst.register.name);
    });
    return allProgramCounterWrites
      ? branchEffects[0] as AssignExpression
      : undefined;
  }

  private isConditionalStatusEffect(
    effect: ConditionalEffectExpression,
  ): boolean {
    const branchEffects = [...effect.whenTrue, ...effect.whenFalse];
    return branchEffects.length > 0 && branchEffects.every((branchEffect) => {
      if (branchEffect instanceof ConditionalEffectExpression) {
        return this.isConditionalStatusEffect(branchEffect);
      }
      if (!(branchEffect instanceof AssignExpression)) return false;
      const dst = branchEffect.dst;
      return dst instanceof RegisterExpression &&
        this.ctx.callArgRecovery.isFlagRegister(dst.register.name);
    });
  }

  private findReturnExpr(
    bb?: IRBasicBlock,
    idx?: number,
  ): ExprNode | undefined {
    if (!bb || typeof idx !== "number") return undefined;

    const local = this.returnExprFromScan(bb.instructions, idx);
    if (local !== undefined) return local;

    // A ret block reached from several paths (`call puts; jmp merge` per
    // case) has no single producer: spell the return register, so each
    // path's own assignment stays live and the tail inliner folds it.
    if (bb.predecessors.size > 1) {
      const primary = this.ctx.currentFunctionReturnStorage ??
        this.ctx.callArgRecovery.returnValueRegisters()[0];
      return primary
        ? this.ctx.exprMapper.mapOperand(new IRRegister(primary, 64))
        : undefined;
    }

    // The block-local scan misses producers when the ret sits alone in
    // its block (e.g. a checked add followed by a guarded return).
    // Fall back to the flattened list, but stop at any control flow —
    // beyond a branch the producer may belong to a different path.
    const ret = bb.instructions[idx];
    const flatIdx = this.ctx.currentInsts.indexOf(ret);
    if (flatIdx < 0) return undefined;
    const scanned = this.returnExprFromScan(
      this.ctx.currentInsts,
      flatIdx,
      true,
    );
    if (scanned !== undefined) return scanned;
    const primary = this.ctx.currentFunctionReturnStorage ??
      this.ctx.callArgRecovery.returnValueRegisters()[0];
    const arch = this.ctx.callArgRecovery.archModel();
    const incoming = this.ctx.argSnapshots?.get(ret.addr)?.regs;
    if (
      primary &&
      [...arch.aliasesOf(primary)].some((name) => incoming?.has(name))
    ) {
      const value = incoming?.get(arch.canonicalRegister(primary) ?? primary);
      // A snapshot freezes reads at their producer. Replaying a memory
      // load or a readAt register here may use the next iteration's pointer
      // or a value overwritten by a later call. Only immutable inputs and
      // constants can be rematerialized without a path-specific proof.
      let stable = true;
      if (value) {
        walkIRExpression(value, {
          visitExpression: (expr) => {
            if (expr instanceof RegisterExpression) {
              if (
                !expr.register.entry || !functionParameterForRegister(
                  this.ctx.currentFunctionParams,
                  expr.register.name,
                  arch,
                )
              ) stable = false;
            } else if (
              !(expr instanceof ConstantExpression ||
                expr instanceof BinaryOpExpression ||
                expr instanceof UnaryOpExpression ||
                expr instanceof ConditionalExpression ||
                expr instanceof ConversionExpression)
            ) {
              stable = false;
            }
          },
        });
      }
      if (value && stable) {
        return this.ctx.exprMapper.mapExpr(value);
      }
      return new VarRefExpr(
        [ret.addr, ret.endAddr],
        primary,
        TypeInfo.integer(arch.registerBitWidth(primary)),
      );
    }
    const parameter = functionParameterForRegister(
      this.ctx.currentFunctionParams,
      primary,
      arch,
    );
    if (parameter && primary && this.isOriginalParameter(primary, ret)) {
      return new VarRefExpr(
        [ret.addr, ret.endAddr],
        parameter.name,
        parameter.type,
      );
    }
    return undefined;
  }

  private returnExprFromScan(
    insts: IRInstruction[],
    idx: number,
    stopAtControlFlow = false,
  ): ExprNode | undefined {
    const resultRegisters = this.ctx.callArgRecovery.returnValueRegisters();
    const multi = this.ctx.multiRegisterReturn;
    if (multi && resultRegisters.length >= multi.registerCount) {
      const parts = resultRegisters.slice(0, multi.registerCount).map((reg) =>
        this.returnRegisterExprFromScan(reg, insts, idx, stopAtControlFlow)
      );
      if (parts.every((part) => part !== undefined)) {
        const combined = multi.combine(parts as ExprNode[]);
        if (combined) return combined;
      }
    }

    const primary = this.ctx.currentFunctionReturnStorage ?? resultRegisters[0];
    return primary
      ? this.returnRegisterExprFromScan(
        primary,
        insts,
        idx,
        stopAtControlFlow,
        true,
      )
      : this.returnExprMatchingRegister(
        (register) =>
          this.ctx.callArgRecovery.isPrimaryReturnRegister(register),
        insts,
        idx,
        stopAtControlFlow,
        true,
      );
  }

  private returnRegisterExprFromScan(
    register: string,
    insts: IRInstruction[],
    idx: number,
    stopAtControlFlow = false,
    allowCallResult = false,
  ): ExprNode | undefined {
    return this.returnExprMatchingRegister(
      (candidate) =>
        this.ctx.callArgRecovery.registerWriteDefines(candidate, register),
      insts,
      idx,
      stopAtControlFlow,
      allowCallResult,
      register,
    );
  }

  private returnExprMatchingRegister(
    matches: (register: string | undefined) => boolean,
    insts: IRInstruction[],
    idx: number,
    stopAtControlFlow = false,
    allowCallResult = false,
    readRegister?: string,
  ): ExprNode | undefined {
    const blocks = this.ctx.instructionBlocks;
    const consumerBlock = blocks?.get(insts[idx]?.addr);
    for (let j = idx - 1; j >= Math.max(0, idx - 24); j--) {
      const prev = insts[j];
      if (prev.callSummary?.doesNotReturn && !prev.conditionalCall) {
        return undefined;
      }
      if (
        blocks &&
        (consumerBlock === undefined || blocks.get(prev.addr) !== consumerBlock)
      ) {
        return undefined;
      }
      if (allowCallResult && readRegister && this.isSyscallInstruction(prev)) {
        const statement = this.mapSyscall(prev, [prev.addr, prev.endAddr]);
        if (
          statement instanceof ExprStmtNode &&
          statement.expr instanceof CallExpr && statement.expr.doesNotReturn
        ) return undefined;
        const convention = this.ctx.r2?.getSyscallConvention?.();
        return convention?.returnRegister &&
            this.ctx.callArgRecovery.sameRegister(
              convention.returnRegister,
              readRegister,
            )
          ? new VarRefExpr(
            [prev.addr, prev.endAddr],
            convention.returnRegister,
            TypeInfo.integer(convention.bits, true),
          )
          : undefined;
      }
      if (instructionHasStateBarrier(prev) || prev.unlifted?.length) {
        return undefined;
      }
      if (
        stopAtControlFlow &&
        (prev.opcode === IROpcode.Jmp || prev.opcode === IROpcode.CJmp ||
          prev.opcode === IROpcode.Ret)
      ) {
        return undefined;
      }
      const zeroedReturn = this.zeroedRegister(prev, matches);
      if (zeroedReturn) return zeroedReturn;
      if (prev.opcode === IROpcode.Call || prev.isCall()) {
        if (
          readRegister && prev.callStorage?.preservedRegisters &&
          this.ctx.callArgRecovery.archModel().isPreservedByCall(
            prev,
            readRegister,
          )
        ) continue;
        if (!allowCallResult) return undefined;
        const call = this.mapCallExpr(prev, [prev.addr, prev.endAddr]);
        const storage = call.returnStorage ??
          this.ctx.callArgRecovery.archModel().returnStorageForType(
            call.typeInfo,
          );
        // A profile can name the full physical result register even when the
        // signature proves a narrow scalar result (int in x0, read as w0).
        const arch = this.ctx.callArgRecovery.archModel();
        const category = parseCTypeShape(call.typeInfo?.name)?.scalar?.category;
        const bank = readRegister && arch.registerBank(readRegister);
        const typedView = readRegister && storage &&
          arch.sameRegister(storage, readRegister) && call.typeInfo &&
          call.typeInfo.size === arch.registerBitWidth(readRegister) &&
          ((bank === "gpr" && !call.typeInfo.isPointer &&
            ["integer", "character", "boolean"].includes(category || "")) ||
            bank === "fpu" && category === "floating");
        return storage && (matches(storage) || typedView) ? call : undefined;
      }
      if (prev.opcode === IROpcode.Cmov) {
        const target = this.operandName(prev.operands?.[0]);
        if (!matches(target)) {
          if (
            readRegister && target && this.ctx.callArgRecovery.archModel()
              .overlappingRegisters(readRegister).has(target)
          ) return undefined;
          continue;
        }
        const parsed = this.parseConditionalMove(
          prev,
          [prev.addr, prev.endAddr],
        );
        if (parsed) {
          // cset/csel can overwrite the register whose earlier value supplied
          // their condition. Resolve that read at the producer, just as for
          // an arithmetic in-place update, before moving it into a return.
          const destination = new IRRegister(
            target!,
            this.ctx.callArgRecovery.archModel().registerBitWidth(target!),
          );
          const value = this.resolveInPlaceUpdate(
            parsed.value,
            destination,
            insts,
            j,
            allowCallResult,
          );
          return value && this.readsRewrittenBefore(
              value,
              insts,
              j,
              instructionExprs(prev).length - 1,
              idx,
            )
            ? this.ctx.exprMapper.mapOperand(destination)
            : value;
        }
        return undefined;
      }
      // A multi-effect instruction (x86 `xchg` lifts to a swap) may define
      // the register in any of its effects, not only the last one.
      const effects = instructionExprs(prev);
      if (
        readRegister && effects.some((effect) =>
          effect instanceof ConditionalEffectExpression
        ) &&
        this.writesRegisterView(prev, readRegister)
      ) {
        return this.ctx.exprMapper.mapOperand(
          new IRRegister(
            readRegister,
            this.ctx.callArgRecovery.archModel().registerBitWidth(readRegister),
          ),
        );
      }
      for (let e = effects.length - 1; e >= 0; e--) {
        const effect = effects[e];
        if (!(effect instanceof AssignExpression)) {
          continue;
        }
        const dst = effect.dst;
        if (!(dst instanceof RegisterExpression)) {
          continue;
        }
        const rname = dst.register.name;
        if (!matches(rname)) {
          if (
            readRegister && this.ctx.callArgRecovery.archModel()
              .overlappingRegisters(readRegister).has(rname)
          ) {
            return undefined;
          }
          continue;
        }
        if (
          allowCallResult && effect.src instanceof RegisterExpression &&
          !this.ctx.callArgRecovery.sameRegister(
            rname,
            effect.src.register.name,
          )
        ) {
          const source = this.returnRegisterExprFromScan(
            effect.src.register.name,
            insts,
            j,
            true,
            true,
          );
          // Keep the copy's destination live: call-result folding may put
          // the call there, while its outgoing register held an older argument.
          if (source instanceof CallExpr && source.returnStorage) {
            return this.ctx.exprMapper.mapOperand(dst.register);
          }
        }
        // Map at the producer's program point: scanning back from the ret
        // itself would see epilogue register restores (e.g. "ldp x20, x19")
        // and lose constant bases such as adrp page addresses.
        this.ctx.exprMapper.updateContext({ currentInstruction: prev });
        const mapped = this.ctx.exprMapper.mapExpr(effect.src);
        this.ctx.exprMapper.updateContext({ currentInstruction: undefined });
        // Inlining a producer whose inputs are rewritten before the return
        // (`eax = ebx; ebx = swap; ret`) would read the new values: keep
        // the register, its assignment statement carries the value.
        if (this.readsRewrittenBefore(mapped, insts, j, e, idx)) {
          return this.ctx.exprMapper.mapOperand(dst.register);
        }
        // A floating result converted from a raw integer register reads
        // better as the variable its assignment statement already named.
        const arch = this.ctx.callArgRecovery.archModel();
        if (
          arch.registerBank(rname) === "fpu" &&
          [...variableReadNames(mapped)].some((name) =>
            arch.isRegister(name) && arch.registerBank(name) === "gpr"
          )
        ) {
          return this.ctx.exprMapper.mapOperand(dst.register);
        }
        const resolved = this.resolveInPlaceUpdate(
          mapped,
          dst.register,
          insts,
          j,
          allowCallResult,
        );
        return resolved
          ? truncateInteger(resolved, dst.register.size)
          : resolved;
      }
    }
    return undefined;
  }

  /**
   * Whether a register read by `value` is assigned after effect `effectIdx`
   * of instruction `from` and before instruction `until`.
   */
  private readsRewrittenBefore(
    value: ExprNode,
    insts: IRInstruction[],
    from: number,
    effectIdx: number,
    until: number,
  ): boolean {
    if (
      someAst(
        value,
        (node) => node instanceof MemExpr && !!node.hardwareRegister,
      )
    ) return true;
    const arch = this.ctx.callArgRecovery.archModel();
    const names = variableReadNames(value);
    walkAst(value, (node) => {
      if (!(node instanceof CallExpr) || node.callee) return;
      for (const token of node.func.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? []) {
        if (arch.isRegister(token)) names.add(token);
      }
    });
    const reads = [...names].filter((name) => arch.isRegister(name));
    if (
      containsCall(value) &&
      insts.slice(from + 1, until).some((inst) =>
        instructionExprs(inst).some((effect) =>
          effect instanceof ConditionalEffectExpression ||
          effect instanceof AssignExpression &&
            (effect.dst instanceof MemoryExpression ||
              (effect.dst as unknown) instanceof IRMemoryRef)
        )
      )
    ) return true;
    if (reads.length === 0) return false;
    const rewritesRead = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return [effect.condition, ...effect.whenTrue, ...effect.whenFalse].some(
          rewritesRead,
        );
      }
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression)
      ) return false;
      const written = effect.dst.register.name;
      return reads.some((name) => arch.overlappingRegisters(name).has(written));
    };
    for (let k = from; k < until; k++) {
      if (
        k > from &&
        this.writtenRegisters(insts[k]).some((written) =>
          reads.some((name) => arch.overlappingRegisters(name).has(written))
        )
      ) return true;
      const effects = instructionExprs(insts[k]);
      for (let e = k === from ? effectIdx + 1 : 0; e < effects.length; e++) {
        if (rewritesRead(effects[e])) return true;
      }
    }
    return false;
  }

  /**
   * A producer that updates the return register in place (`add w0, w0, 7`
   * after `bl add_one`) reads what an earlier producer left there. Inlining
   * only the update repeats it: the statement survives because its register
   * is still read, and the return performs the arithmetic again. Resolve the
   * inner read the same way and substitute it; when the earlier value is
   * unknown, return the plain register so nothing is duplicated.
   */
  private resolveInPlaceUpdate(
    mapped: ExprNode,
    destination: IRRegister,
    insts: IRInstruction[],
    idx: number,
    allowCallResult: boolean,
  ): ExprNode | undefined {
    const arch = this.ctx.callArgRecovery.archModel();
    const dstName = destination.name;
    const selfReads = variableReads(mapped).filter((read) =>
      arch.overlappingRegisters(dstName).has(read.name)
    );
    if (selfReads.length === 0) return mapped;
    // Resolve the actual read view (AL/AX), not the wider destination (RAX).
    const readName = selfReads[0].name;
    if (selfReads.some((read) => read.name !== readName)) return mapped;
    if (this.inPlaceDepth >= MAX_IN_PLACE_CHAIN) {
      return this.ctx.exprMapper.mapAssignmentTarget(
        new RegisterExpression(destination),
      );
    }
    this.inPlaceDepth++;
    let inner: ExprNode | undefined;
    try {
      inner = this.returnExprMatchingRegister(
        (candidate) => arch.registerWriteDefines(candidate, readName),
        insts,
        idx,
        true,
        allowCallResult,
        readName,
      );
    } finally {
      this.inPlaceDepth--;
    }
    const callIndex = inner instanceof CallExpr
      ? insts.findIndex((inst) => inst.addr === inner.addrRange[0])
      : -1;
    const intervening = callIndex >= 0 ? insts.slice(callIndex + 1, idx) : [];
    if (
      // A stale input may have forced the earlier producer to keep its
      // destination. Substituting it would repeat the final update.
      inner === undefined ||
      variableReads(inner).some((read) =>
        arch.overlappingRegisters(dstName).has(read.name)
      ) || containsCall(inner) &&
        (selfReads.length > 1 || callIndex < 0 || intervening.length > 1 ||
          intervening.some((inst) => inst.opcode !== IROpcode.Cmp))
    ) {
      return this.ctx.exprMapper.mapAssignmentTarget(
        new RegisterExpression(destination),
      );
    }
    let result: AstNode = mapped;
    for (const name of new Set(selfReads.map((read) => read.name))) {
      result = replaceVariableReads(
        result,
        name,
        () => truncateInteger(inner, arch.registerBitWidth(name)),
      );
    }
    return result as ExprNode;
  }

  private zeroedRegister(
    inst: IRInstruction,
    matches: (register: string | undefined) => boolean,
  ): ConstExpr | undefined {
    const mnemonic = ((inst as any).mnemonic || "").toLowerCase();
    if (!zeroesWithSelfOperands(mnemonic)) return undefined;
    const destination = this.operandName(inst.operands?.[0]);
    const source = inst.operands.length >= 3 ? 1 : 0;
    const lhs = this.operandName(inst.operands?.[source]);
    const rhs = this.operandName(inst.operands?.[source + 1]);
    if (
      !lhs || lhs !== rhs || !matches(destination)
    ) {
      return undefined;
    }
    return new ConstExpr([inst.addr, inst.endAddr], 0 as any);
  }

  private operandName(op: IROperand | undefined): string | undefined {
    if (!op) return undefined;
    if ("name" in op && typeof op.name === "string") return op.name;
    if (
      "register" in op && op.register && typeof op.register === "object" &&
      "name" in op.register && typeof op.register.name === "string"
    ) {
      return op.register.name;
    }
    const text = typeof op.toString === "function" ? op.toString() : String(op);
    return text || undefined;
  }

  private operandNumber(op: IROperand | undefined): number | undefined {
    if (!op) return undefined;
    if (op instanceof IRConstant) return Number(op.value);
    if ("value" in op && typeof op.value === "number") return op.value;
    if (
      "constant" in op && op.constant && typeof op.constant === "object" &&
      "value" in op.constant && typeof op.constant.value === "number"
    ) {
      return op.constant.value;
    }
    return undefined;
  }

  private mapDirectCall(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode {
    return new ExprStmtNode(range, this.mapCallExpr(inst, range));
  }

  /**
   * Build (or reuse the fact's) CallExpr for a callsite: name and args
   * are pinned, the call is type-annotated and recorded back on the fact
   * so later consumers share one node.
   */
  private buildCallNode(
    range: AddrRange,
    fnName: string,
    fact: CallSiteFact | undefined,
    args: ExprNode[],
    callKind?: string,
  ): CallExpr {
    if (fact?.rustCall) {
      fact.returnValue = fact.rustCall;
      return fact.rustCall;
    }
    const callable = GlobalConfig.getBoolean("lift.callables") !== false
      ? fact?.callable
      : undefined;
    const plain = !callable && !fact?.returnValue?.callee
      ? fortifiedCall(fnName, args)
      : undefined;
    if (plain) ({ name: fnName, args } = plain);
    const callNode = fact?.returnValue || new CallExpr(range, fnName, args);
    callNode.func = fnName;
    callNode.args = callable ? [...callable.args] : args;
    callNode.callKind = callKind;
    callNode.targetAddr = fact?.targetAddr;
    callNode.functionSummary = fact?.functionSummary;
    if (fact?.callable) {
      callNode.callee = callable?.callee;
      callNode.receiver = callable?.receiver;
      callNode.typeInfo = callable?.resultType;
    }
    if (
      !callNode.callee &&
      !(isObjectiveCMessageSend(fnName) && callNode.typeInfo)
    ) {
      this.annotateCallWithType(callNode, fnName, args);
    }
    if (
      !callNode.callee && callNode.targetAddr !== undefined &&
      this.ctx.r2?.getGoFunctionAt?.(callNode.targetAddr) &&
      isGoPanicHelper(fnName)
    ) {
      callNode.doesNotReturn = true;
      callNode.typeInfo = new TypeInfo("void", 0);
    }
    if (!callNode.callee && arcOperandRegister(fnName)) {
      callNode.typeInfo = new TypeInfo("void", 0);
    }
    // An ABI result slot does not imply a value when the prototype says void.
    if (callNode.typeInfo?.name === "void") {
      callNode.returnStorage = undefined;
    } else if (fact?.returnStorage) callNode.returnStorage = fact.returnStorage;
    if (fact) fact.returnValue = callNode;
    return callNode;
  }

  private mapCallExpr(inst: IRInstruction, range: AddrRange): CallExpr {
    const fact = this.callSiteFact(inst);
    const fnName = fact?.target || this.functionNameFromOperand(inst) ||
      "<unknown>";

    const args = fact
      ? [...fact.args]
      : inst.operands.slice(1).map((o) => this.ctx.exprMapper.mapOperand(o));

    const callNode = this.buildCallNode(
      range,
      fnName,
      fact,
      args,
      inst.mnemonic,
    );

    this.log.info(
      `direct-call at 0x${
        inst.addr.toString(16)
      } -> ${fnName} args=${args.length}`,
    );
    return callNode;
  }

  private callSiteFact(inst: IRInstruction): CallSiteFact | undefined {
    return this.ctx.callSiteFacts?.get(inst.addr);
  }

  private mapConditionalMove(
    inst: IRInstruction,
    range: AddrRange,
  ): AssignmentNode | undefined {
    const parsed = this.parseConditionalMove(inst, range);
    return parsed
      ? new AssignmentNode(range, parsed.target, parsed.value)
      : undefined;
  }

  private parseConditionalMove(
    inst: IRInstruction,
    range: AddrRange,
  ): { target: VarRefExpr; value: ConditionalExpr } | undefined {
    if (inst.opcode !== IROpcode.Cmov) return undefined;
    const code = this.conditionalMoveCode(inst);
    if (!code) return undefined;

    const dstReg = this.operandName(inst.operands?.[0]);
    if (!dstReg) return undefined;
    // The arms of the arithmetic forms (`cset Rd, cc` = `csinc Rd, wzr, wzr,
    // !cc`) come from the lifted ESIL: r2 lists only the destination (and
    // for cinc/cinv/cneg one source) as structured operands.
    const mnemonic = String((inst as any).mnemonic || "").toLowerCase();
    const needsLiftedArms = [
      "csinc",
      "csinv",
      "csneg",
      "cinc",
      "cinv",
      "cneg",
      "cset",
    ].includes(mnemonic);
    const lifted = needsLiftedArms && inst.expr instanceof AssignExpression &&
        inst.expr.src instanceof ConditionalExpression
      ? inst.expr.src
      : undefined;
    const trueReg = this.operandName(inst.operands?.[1]);
    const falseReg = this.operandName(inst.operands?.[2]) || dstReg;
    if (!lifted && !/^set[a-z]+$/.test(mnemonic) && (!trueReg || !falseReg)) {
      return undefined;
    }
    const condition = inst.sourceCondition ??
      this.buildConditionFromRecentCmp(inst, code);
    if (!condition) return undefined;

    if (condition instanceof BinaryExpr && /^set[a-z]+$/.test(mnemonic)) {
      const signed = [
        "l",
        "lt",
        "nge",
        "le",
        "ng",
        "g",
        "gt",
        "nle",
        "ge",
        "nl",
      ].includes(code);
      condition.integer = integerSemantics(
        condition.left.integer?.bits ?? condition.left.typeInfo?.size ?? 64,
        signed,
      );
      return {
        target: new VarRefExpr(range, dstReg),
        value: new ConditionalExpr(
          range,
          condition,
          new ConstExpr(range, 1),
          new ConstExpr(range, 0),
        ),
      };
    }

    // `csel x8, xzr, x20, eq` selects the literal zero, not a variable.
    const arm = (name: string) =>
      this.resolveRegisterValueBefore(name, inst) ||
      (this.ctx.callArgRecovery.archModel().isZeroRegister(name)
        ? new ConstExpr(range, 0)
        : new VarRefExpr(range, name));
    const trueExpr = lifted
      ? this.ctx.exprMapper.mapExpr(lifted.whenTrue)
      : arm(trueReg!);
    const falseExpr = lifted
      ? this.ctx.exprMapper.mapExpr(lifted.whenFalse)
      : arm(falseReg);
    return {
      target: new VarRefExpr(range, dstReg),
      value: new ConditionalExpr(range, condition, trueExpr, falseExpr),
    };
  }

  private conditionalMoveCode(inst: IRInstruction): string | undefined {
    const set = /^set([a-z]+)$/.exec(inst.mnemonic?.toLowerCase() ?? "");
    if (set) return set[1];
    const structured = (inst as any).condCode;
    if (typeof structured === "string" && structured.length > 0) {
      return structured.toLowerCase();
    }
    const mnemonic = String((inst as any).mnemonic || "").toLowerCase();
    if (mnemonic.startsWith("cmov") && mnemonic.length > 4) {
      return mnemonic.slice(4);
    }
    if (["csel", "csinc", "csinv", "csneg"].includes(mnemonic)) {
      return this.operandName(inst.operands?.[inst.operands.length - 1])
        ?.toLowerCase();
    }
    return undefined;
  }

  private writtenRegisters(inst: IRInstruction): string[] {
    const writes: string[] = [];
    const visit = (effect: IRExpression): void => {
      if (effect instanceof ConditionalEffectExpression) {
        [...effect.whenTrue, ...effect.whenFalse].forEach(visit);
      } else if (effect instanceof AssignExpression) {
        const dst = effect.dst as unknown;
        if (dst instanceof RegisterExpression) writes.push(dst.register.name);
        else if (dst instanceof IRRegister) writes.push(dst.name);
      }
    };
    const effects = instructionExprs(inst);
    effects.forEach(visit);
    if (
      !effects.length && inst.opcode !== IROpcode.Cmp && !inst.isJump() &&
      !inst.isCall()
    ) {
      const dst = inst.operands[0];
      if (dst instanceof IRRegister) writes.push(dst.name);
    }
    return writes;
  }

  /** A loop can advance its counter after CMP but before the back edge.
   * Capture the predicate where the machine read the previous value. */
  overwrittenLoopComparison(bb: IRBasicBlock): BranchConditionFact | undefined {
    const insts = bb.instructions;
    const branch = insts.at(-1);
    if (
      branch?.opcode !== IROpcode.CJmp || branch.jump === undefined ||
      branch.jump > bb.addr ||
      branch.sourceCondition || branch.branchPredicate ||
      branch.unlifted?.length
    ) return;
    const recovery = new ConditionRecovery(
      insts,
      (op) => this.ctx.exprMapper.mapOperand(op),
    );
    const fact = recovery.branchFactAt(insts.length - 1);
    if (!fact) return;
    const { cmp, cmpIdx } = fact;
    if (
      cmp.mnemonic !== "cmp" || cmp.sourceStatement || cmp.unlifted?.length ||
      instructionHasStateBarrier(cmp) ||
      !cmp.operands.every((op) =>
        op instanceof IRRegister || op instanceof IRConstant
      )
    ) return;
    const gap = insts.slice(cmpIdx + 1, -1);
    if (
      !gap.some((inst) =>
        cmp.operands.some((op) =>
          op instanceof IRRegister && this.writesRegisterView(inst, op.name)
        )
      ) ||
      gap.some((inst) =>
        inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        !this.preservesConditionFlags(inst)
      )
    ) return;
    return fact;
  }

  private writesRegisterView(inst: IRInstruction, name: string): boolean {
    const overlaps = this.ctx.callArgRecovery.archModel().overlappingRegisters(
      name,
    );
    return this.writtenRegisters(inst).some((written) => overlaps.has(written));
  }

  /** Only cross fully modelled register computations that preserve flags. */
  private preservesConditionFlags(inst: IRInstruction): boolean {
    if (
      inst.opcode === IROpcode.Cmp || inst.setsFlags ||
      this.writtenRegisters(inst).some((name) =>
        this.ctx.callArgRecovery.isFlagRegister(name)
      )
    ) return false;
    const pure = (value: IRExpression): boolean => {
      if (
        value instanceof ConstantExpression ||
        value instanceof RegisterExpression
      ) return true;
      if (value instanceof UnaryOpExpression) return pure(value.operand);
      if (value instanceof BinaryOpExpression) {
        return pure(value.left) && pure(value.right);
      }
      if (value instanceof ConditionalExpression) {
        return pure(value.condition) && pure(value.whenTrue) &&
          pure(value.whenFalse);
      }
      if (value instanceof ConversionExpression) {
        return pure(value.value) && (!value.size || pure(value.size));
      }
      // Loads and stores leave NZCV alone (`cmp; ldr; csel`, `tst; stp;
      // csel`); the caller rejects memory operands once a store intervenes.
      return value instanceof MemoryExpression &&
        !value.memref.hardwareRegister;
    };
    const registerEffect = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return pure(effect.condition) &&
          [...effect.whenTrue, ...effect.whenFalse].every(registerEffect);
      }
      return effect instanceof AssignExpression &&
        (effect.dst instanceof RegisterExpression ||
          effect.dst instanceof MemoryExpression &&
            pure(effect.dst)) &&
        pure(effect.src);
    };
    const effects = instructionExprs(inst);
    if (effects.length) return effects.every(registerEffect);
    return inst.opcode === IROpcode.Nop ||
      (inst.opcode === IROpcode.Cmov &&
        inst.operands.slice(0, 3).length === 3 &&
        inst.operands.slice(0, 3).every((operand) =>
          operand instanceof IRRegister
        ));
  }

  private isOriginalParameter(name: string, producer: IRInstruction): boolean {
    const index = this.ctx.currentInsts.indexOf(producer);
    if (index < 0) return false;
    if (this.ctx.basicBlocks) {
      const address = this.ctx.instructionBlocks?.get(producer.addr);
      const block = address === undefined
        ? undefined
        : this.ctx.basicBlocks.get(address);
      // A loop header can be reached again after its incoming register was
      // rewritten. Sorted instruction prefixes alone do not prove entry state.
      if (!block || block.predecessors.size > 0) return false;
    } else if (
      this.ctx.currentInsts.slice(index + 1).some((inst) => inst.isJump())
    ) {
      // Standalone mapper callers may omit CFG facts; an unknown future jump
      // could reenter the producer, so retain a register read instead.
      return false;
    }
    return !this.ctx.currentInsts.slice(0, index).some((inst) =>
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      !!inst.unlifted?.length ||
      instructionHasStateBarrier(inst) || this.writesRegisterView(inst, name)
    );
  }

  private conditionValueStillAvailable(
    value: ExprNode,
    producerIndex: number,
    consumerIndex: number,
  ): boolean {
    const arch = this.ctx.callArgRecovery.archModel();
    const registers = [...variableReadNames(value)].filter((name) =>
      arch.isRegister(name)
    );
    return !this.ctx.currentInsts.slice(producerIndex, consumerIndex).some((
      inst,
    ) => registers.some((name) => this.writesRegisterView(inst, name)));
  }

  /** A store between producer and consumer may change a loaded operand. */
  private memoryRewrittenBetween(
    values: ExprNode[],
    from: number,
    to: number,
  ): boolean {
    const reads = values.some((value) =>
      someAst(
        value,
        (node) =>
          node instanceof MemExpr || node instanceof ArrayAccessExpr ||
          node instanceof MemberAccessExpr ||
          node instanceof VarRefExpr &&
            !this.ctx.callArgRecovery.archModel().isRegister(node.name),
      )
    );
    if (!reads) return false;
    const stores = (effect: IRExpression): boolean =>
      effect instanceof AssignExpression &&
        effect.dst instanceof MemoryExpression ||
      effect instanceof ConditionalEffectExpression &&
        [...effect.whenTrue, ...effect.whenFalse].some(stores);
    return this.ctx.currentInsts.slice(from, to).some((inst) =>
      instructionExprs(inst).some(stores)
    );
  }

  // AArch64 Z and N test the stored result. Replaying a load through its
  // overwritten base or looking past a call can compare a stale value.
  private armFlagResult(prev: IRInstruction): IRRegister | undefined {
    if (!prev.setsFlags || prev.sourceStatement) return;
    const dst = prev.operands[0];
    if (
      prev.unlifted?.length || instructionHasStateBarrier(prev) ||
      !(prev.expr instanceof AssignExpression) ||
      !(prev.expr.dst instanceof RegisterExpression) ||
      !(prev.expr.src instanceof BinaryOpExpression) ||
      !(dst instanceof IRRegister) || !/^[wx]\d+$/.test(dst.name) ||
      dst.size !== (dst.name[0] === "w" ? 32 : 64) ||
      prev.expr.dst.register.name !== dst.name ||
      instructionExprs(prev).length !== 1 ||
      !(prev.mnemonic === "subs" && prev.expr.src.op === BinaryOperator.Sub ||
        prev.mnemonic === "adds" && prev.expr.src.op === BinaryOperator.Add ||
        prev.mnemonic === "ands" && prev.expr.src.op === BinaryOperator.And)
    ) return;
    return dst;
  }

  private storedResult(
    result: IRRegister,
    range: AddrRange,
    arm = false,
  ): ExprNode {
    // This is a read after the write, never a frozen entry/source read.
    const value = this.ctx.exprMapper.mapOperand(
      new IRRegister(result.name, result.size),
    );
    if (!arm || result.size !== 32) return value;
    // The W and X views can share one 64-bit local.
    const narrow = new CastExpr(
      range,
      TypeInfo.integer(32, false) as any,
      value,
    );
    narrow.registerTruncation = true;
    return narrow;
  }

  private buildConditionFromRecentCmp(
    inst: IRInstruction,
    code: string,
  ): BinaryExpr | undefined {
    const idx = this.ctx.currentInsts.indexOf(inst);
    if (idx < 0) return undefined;

    for (let i = idx - 1; i >= 0; i--) {
      const prev = this.ctx.currentInsts[i];
      const blocks = this.ctx.instructionBlocks;
      if (
        blocks &&
        (blocks.get(inst.addr) === undefined ||
          blocks.get(prev.addr) !== blocks.get(inst.addr))
      ) return undefined;
      if (
        instructionHasStateBarrier(prev) || prev.unlifted?.length ||
        prev.isCall() || prev.isJump() || prev.isReturn()
      ) return undefined;
      if (/^(?:ccm[pn]|fccmp)$/.test(prev.mnemonic?.toLowerCase() ?? "")) {
        const recovery = new ConditionRecovery(
          this.ctx.currentInsts,
          (op) => this.mapConditionOperand(inst, op),
          (a, b) => this.ctx.callArgRecovery.sameRegister(a, b),
        );
        return recovery.adjacentEquality(idx, blocks) ??
          recovery.conditionFromConsumer(inst, prev);
      }
      if (code === "vs" || code === "vc") {
        if (!prev.setsFlags && prev.opcode !== IROpcode.Cmp) {
          if (!this.preservesConditionFlags(prev)) return undefined;
          continue;
        }
        const condition = overflowCondition(
          [prev.addr, prev.endAddr],
          code,
          prev,
          (op) => {
            const value = this.operandNumber(op);
            return value !== undefined
              ? new ConstExpr([prev.addr, prev.endAddr], value as any)
              : this.preSubtractionOperand(op, prev);
          },
        );
        if (
          !condition ||
          !this.conditionValueStillAvailable(condition.left, i + 1, idx)
        ) return undefined;
        return condition;
      }
      // MI/PL test the sign bit of the wrapped result, not the signed
      // ordering of the operands (which also depends on overflow).
      const sign = code === "mi" || code === "pl";
      const result = (sign || code === "eq" || code === "ne") &&
        this.armFlagResult(prev);
      if (result) {
        const range: AddrRange = [prev.addr, inst.endAddr];
        const value = this.storedResult(result, range, true);
        if (!this.conditionValueStillAvailable(value, i + 1, idx)) {
          return undefined;
        }
        if (sign) {
          const test = new BinaryExpr(
            range,
            code === "mi" ? BinaryOperator.Lt : BinaryOperator.Ge,
            value,
            new ConstExpr(range, 0),
          );
          test.integer = integerSemantics(result.size, true);
          return test;
        }
        return new BinaryExpr(
          range,
          code === "eq" ? BinaryOperator.Eq : BinaryOperator.Ne,
          value,
          new ConstExpr(range, 0),
        );
      }
      const cmp = this.parseCmp(prev, code);
      if (!cmp) {
        if (!this.preservesConditionFlags(prev)) return undefined;
        continue;
      }
      let left: ExprNode;
      let right: ExprNode;
      const rightValue = cmp.floating
        ? undefined
        : this.operandNumber(cmp.right);
      this.ctx.exprMapper.updateContext({ currentInstruction: prev });
      try {
        left = cmp.writesResult
          ? this.preSubtractionOperand(cmp.left, prev)
          : this.cmpOperandExpr(cmp.left, prev);
        right = rightValue !== undefined
          ? new ConstExpr(
            [prev.addr, prev.endAddr],
            // Past 2^53 only the operand's bigint is exact.
            (cmp.right instanceof IRConstant
              ? cmp.right.value
              : rightValue) as any,
          )
          : cmp.writesResult
          ? this.preSubtractionOperand(cmp.right, prev)
          : this.cmpOperandExpr(cmp.right, prev);
      } finally {
        this.ctx.exprMapper.updateContext({ currentInstruction: inst });
      }
      if (
        !this.conditionValueStillAvailable(left, i, idx) ||
        !this.conditionValueStillAvailable(right, i, idx) ||
        this.memoryRewrittenBetween([left, right], i + 1, idx)
      ) return undefined;
      if (cmp.floating) {
        return floatComparison(
          [prev.addr, prev.endAddr],
          code,
          left,
          right,
          "size" in cmp.left && typeof cmp.left.size === "number"
            ? cmp.left.size
            : undefined,
        );
      }
      if (cmp.bitTest) {
        // TEST r,r clears OF and tests the sign and zero bits of r.
        // Therefore a signed cmovcc compares r against zero at its width.
        if (
          prev.mnemonic === "test" && cmp.left instanceof IRRegister &&
          cmp.right instanceof IRRegister && cmp.left.name === cmp.right.name &&
          cmp.left.size === cmp.right.size && /^(?:g|ge|l|le)$/.test(code)
        ) {
          const range: AddrRange = [prev.addr, prev.endAddr];
          const test = new BinaryExpr(
            range,
            conditionCodeToOperator(code)!,
            left,
            new ConstExpr(range, 0),
          );
          test.integer = integerSemantics(cmp.left.size, true);
          return test;
        }
        const equal = ["e", "z", "eq"].includes(code);
        if (!equal && !["ne", "nz"].includes(code)) return undefined;
        const range: AddrRange = [prev.addr, prev.endAddr];
        // An entry Bool's bit zero is its value. Preserve it independently of
        // later writes to the physical argument register (paired String csel).
        const input = this.operandName(cmp.left);
        const parameter = functionParameterForRegister(
          this.ctx.currentFunctionParams,
          input,
          this.ctx.callArgRecovery.archModel(),
        );
        if (
          rightValue === 1 && left instanceof VarRefExpr && input &&
          parameter?.name === left.name &&
          this.isOriginalParameter(input, prev) &&
          ["Bool", "bool"].includes(parameter.type?.name ?? "")
        ) {
          return new BinaryExpr(
            range,
            BinaryOperator.Eq,
            left,
            new ConstExpr(range, equal ? 0 : 1, TypeInfo.boolean()),
          );
        }
        return new BinaryExpr(
          range,
          equal ? BinaryOperator.Eq : BinaryOperator.Ne,
          new BinaryExpr(range, BinaryOperator.And, left, right),
          new ConstExpr(range, 0),
        );
      }
      // Selects use the producer's width even if the recovered
      // parameter or an inlined alternative has a different C type.
      if (
        cmp.left instanceof IRRegister &&
        [8, 16, 32, 64].includes(cmp.left.size) &&
        (this.ctx.callArgRecovery.recompile || prev.mnemonic === "cmn")
      ) {
        const relation = conditionCodeToOperator(code);
        if (relation) {
          const test = new BinaryExpr(
            [prev.addr, prev.endAddr],
            relation,
            left,
            right,
          );
          test.integer = integerSemantics(
            cmp.left.size,
            /^(?:gt|ge|lt|le|g|l|nl|nge|nle|ng)$/.test(code),
          );
          return test;
        }
      }
      const zero = new ConstExpr([prev.addr, prev.endAddr], 0 as any);
      const unsigned = (
        signedSide: BinaryOperator,
        ordinarySide: BinaryOperator,
      ): BinaryExpr | undefined => {
        if (rightValue === undefined || rightValue < 0) return undefined;
        return new BinaryExpr(
          [prev.addr, prev.endAddr],
          signedSide === BinaryOperator.Ge
            ? BinaryOperator.LogAnd
            : BinaryOperator.LogOr,
          new BinaryExpr(
            [prev.addr, prev.endAddr],
            signedSide,
            left,
            zero,
          ),
          new BinaryExpr(
            [prev.addr, prev.endAddr],
            ordinarySide,
            left,
            right,
          ),
        );
      };

      switch (code) {
        case "ge":
        case "nl":
          if (rightValue !== undefined) {
            return new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Gt,
              left,
              new ConstExpr([prev.addr, prev.endAddr], (rightValue - 1) as any),
            );
          }
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Ge,
            left,
            right,
          );
        case "g":
        case "gt":
        case "nle":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Gt,
            left,
            right,
          );
        case "l":
        case "lt":
        case "nge":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Lt,
            left,
            right,
          );
        case "le":
        case "ng":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Le,
            left,
            right,
          );
        case "lo":
        case "cc":
        case "b":
        case "nae":
        case "c":
          // Unsigned x < small-positive c is exactly
          // `(x >= 0 && x < c)` when x is displayed as a signed integer.
          return unsigned(BinaryOperator.Ge, BinaryOperator.Lt) ??
            new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Lt,
              left,
              right,
            );
        case "hs":
        case "cs":
        case "ae":
        case "nb":
        case "nc":
          return unsigned(BinaryOperator.Lt, BinaryOperator.Ge) ??
            new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Ge,
              left,
              right,
            );
        case "hi":
        case "a":
        case "nbe":
          return unsigned(BinaryOperator.Lt, BinaryOperator.Gt) ??
            new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Gt,
              left,
              right,
            );
        case "ls":
        case "be":
        case "na":
          return unsigned(BinaryOperator.Ge, BinaryOperator.Le) ??
            new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Le,
              left,
              right,
            );
        case "e":
        case "z":
        case "eq":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Eq,
            left,
            right,
          );
        case "ne":
        case "nz":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Ne,
            left,
            right,
          );
      }
      return undefined;
    }
    return undefined;
  }

  /**
   * The two values a flag setter compares: `cmp a, b`, or a subtraction that
   * keeps its result (`subs Rd,Rn,Rm`, x86 `sub a, b`), which sets the flags
   * exactly like the compare of its operands while also overwriting the
   * destination.
   */
  private parseCmp(
    inst: IRInstruction,
    code = "eq",
  ):
    | {
      left: IROperand;
      right: IROperand;
      writesResult?: boolean;
      bitTest?: boolean;
      floating?: boolean;
    }
    | undefined {
    const operands = inst.operands ?? [];
    if (inst.opcode === IROpcode.Cmp) {
      const mnemonic = inst.mnemonic?.toLowerCase();
      if (
        (mnemonic === "fcmp" || mnemonic === "fcmpe") && operands.length >= 2
      ) {
        return { left: operands[0], right: operands[1], floating: true };
      }
      if (mnemonic === "cmn") {
        const right = cmnThreshold(inst, code);
        return right ? { left: operands[0], right } : undefined;
      }
      if (mnemonic && !["cmp", "tst", "test"].includes(mnemonic)) {
        return undefined;
      }
      return operands.length >= 2
        ? {
          left: operands[0],
          right: operands[1],
          bitTest: mnemonic === "tst" || mnemonic === "test",
        }
        : undefined;
    }
    if (
      inst.setsFlags && inst.expr instanceof AssignExpression &&
      inst.expr.src instanceof BinaryOpExpression &&
      inst.expr.src.op === BinaryOperator.Sub && operands.length >= 2
    ) {
      const three = operands.length >= 3;
      return {
        left: three ? operands[1] : operands[0],
        right: three ? operands[2] : operands[1],
        writesResult: true,
      };
    }
    return undefined;
  }

  /**
   * An operand of a result-keeping subtraction as it was BEFORE the
   * subtraction overwrote its destination: the one-step reaching definition
   * when that is a memory load or a constant (`ldr w8, [i]; subs w8, w8, w9`
   * compares `i`), else the register itself.
   */
  private preSubtractionOperand(
    op: IROperand,
    subtraction: IRInstruction,
  ): ExprNode {
    const name = this.operandName(op);
    const idx = this.ctx.currentInsts.indexOf(subtraction);
    if (name && idx >= 0) {
      for (let i = idx - 1; i >= Math.max(0, idx - 8); i--) {
        const prev = this.ctx.currentInsts[i];
        if (instructionHasStateBarrier(prev)) break;
        if (!(prev.expr instanceof AssignExpression)) continue;
        const dst = prev.expr.dst;
        if (
          !(dst instanceof RegisterExpression) ||
          !this.ctx.callArgRecovery.registerWriteDefines(
            dst.register.name,
            name,
          )
        ) {
          continue;
        }
        const value = prev.expr.src;
        if (
          value instanceof MemoryExpression ||
          value instanceof ConstantExpression
        ) {
          return this.ctx.exprMapper.mapExpr(value);
        }
        break;
      }
    }
    return this.cmpOperandExpr(op, subtraction);
  }

  private cmpOperandExpr(op: IROperand, producer?: IRInstruction): ExprNode {
    const name = this.operandName(op);
    // Only surface parameter names backed by function facts (afvj/afij).
    const parameter = functionParameterForRegister(
      this.ctx.currentFunctionParams,
      name,
      this.ctx.callArgRecovery.archModel(),
    );
    if (
      parameter &&
      (!producer || (name && this.isOriginalParameter(name, producer)))
    ) {
      return new VarRefExpr([0, 0], parameter.name, parameter.type);
    }
    return this.ctx.exprMapper.mapOperand(op);
  }

  /**
   * Evaluate an integer-valued expression built from constants and simple
   * arithmetic (`+`, `-`, `|`, `<<`), used to fold a syscall number that an
   * architecture materializes across a couple of instructions. Undefined for
   * anything not provably constant.
   */
  private evaluateConstantExpr(node: AstNode | undefined): number | undefined {
    if (!node) return undefined;
    if (node instanceof ConstExpr) {
      return typeof node.value === "number" ? node.value : undefined;
    }
    if (node instanceof BinaryExpr) {
      const left = this.evaluateConstantExpr(node.left);
      const right = this.evaluateConstantExpr(node.right);
      if (left === undefined || right === undefined) return undefined;
      const folded = foldIntegerBinary(
        String(node.op),
        new IRConstant(left, 64),
        new IRConstant(right, 64),
      );
      const value = folded && Number(folded.value);
      return Number.isSafeInteger(value) ? value : undefined;
    }
    return undefined;
  }

  /** Whether the instruction is an inline syscall/software interrupt. */
  private isSyscallInstruction(inst: IRInstruction): boolean {
    return GlobalConfig.getBoolean("syscalls") !== false &&
      isInlineSyscall(inst, this.ctx.callArgRecovery.archModel());
  }

  /**
   * Build a call node for an inline syscall. The number is recovered from the
   * reaching constant in the platform's syscall-number register (`SN` role)
   * and resolved to a name and arity through r2's syscall database; arguments
   * come from the syscall convention's registers. When the number is unknown
   * the generic `syscall(number, ...)` form is emitted so no effect is lost.
   */
  private mapSyscall(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode | AssignmentNode | undefined {
    const r2 = this.ctx.r2;
    const numberRegister = r2?.getSyscallNumberRegister?.();
    if (!numberRegister) return undefined;

    const numberExpr = this.syscallRegisterValue(numberRegister, inst, true);
    // Some architectures synthesize the number from small arithmetic
    // (`addiu v0, zero, 0xfa4` reaches as `0 + 4004`), so fold constant
    // expressions before looking the number up.
    const number = this.evaluateConstantExpr(numberExpr);
    const info = number !== undefined
      ? r2?.getSyscallInfo?.(number)
      : undefined;
    const argRegisters: string[] = r2?.getSyscallArgRegisters?.() ?? [];

    // Keep every ABI slot for an unknown number; unresolved named arguments
    // must also retain their position rather than shifting later arguments.
    const convention = r2?.getSyscallConvention?.();
    const argCount = info ? info.argCount : argRegisters.length;
    let args: ExprNode[] = [];
    for (let index = 0; index < argCount; index++) {
      const register = argRegisters[index];
      const stack = convention?.stack;
      const resolved = register
        ? this.syscallRegisterValue(register, inst)
        : stack
        ? this.ctx.exprMapper.mapExpr(
          new MemoryExpression(
            new IRMemoryRef(
              new IRRegister(stack.register, convention!.bits),
              stack.offset + (index - argRegisters.length) * stack.stride,
              undefined,
              1,
              convention!.bits,
            ),
          ),
        )
        : undefined;
      // An architecture that builds a small argument constant across
      // instructions (`addiu a0, zero, 1` → `0 + 1`) folds to the literal.
      const folded = this.evaluateConstantExpr(resolved);
      const value = folded !== undefined && !(resolved instanceof ConstExpr)
        ? new ConstExpr(range, folded)
        : resolved;
      args.push(
        value ?? new VarRefExpr(range, register ?? `syscall_arg${index + 1}`),
      );
    }

    let name: string;
    if (info) {
      name = info.name;
    } else {
      name = "syscall";
      args.unshift(
        number !== undefined
          ? new ConstExpr(range, number)
          : new VarRefExpr(range, numberRegister),
      );
    }
    const selector =
      info?.name === "socketcall" && convention?.os === "linux" &&
        convention.bits === 32 && info.argCount === 2
        ? this.evaluateConstantExpr(args[0])
        : undefined;
    const operation = selector === undefined
      ? undefined
      : linuxSocketcall(selector);
    const expanded = operation && argRegisters[1]
      ? this.socketcallArguments(inst, argRegisters[1], operation[1])
      : undefined;
    if (expanded) {
      name = operation![0];
      args = expanded;
    }
    const call = new CallExpr(range, name, args);
    call.callKind = "syscall";
    call.returnStorage = convention?.returnRegister;
    call.syscall = {
      number,
      formats: expanded ? undefined : info?.formats,
      argumentNames: expanded ? undefined : info?.argumentNames,
      errorRegister: convention?.errorRegister,
      multiplexer: expanded
        ? { name: "socketcall", selector: selector! }
        : undefined,
    };
    const terminates = ["exit", "exit_group"].includes(name);
    call.doesNotReturn = terminates;
    call.typeInfo = terminates
      ? new TypeInfo("void", 0)
      : TypeInfo.integer(convention?.bits || 64, true);
    if (convention?.os === "linux" && info) {
      call.parameterTypes = linuxSyscallParameterTypes(
        name,
        args.length,
        convention.bits,
      );
    }
    if (call.returnStorage && !terminates) {
      return new AssignmentNode(
        range,
        new VarRefExpr(range, call.returnStorage, call.typeInfo),
        call,
      );
    }
    return new ExprStmtNode(range, call);
  }

  private socketcallArguments(
    inst: IRInstruction,
    pointer: string,
    count: number,
  ): ExprNode[] | undefined {
    const block = this.ctx.instructionBlocks?.get(inst.addr);
    const end = this.ctx.currentInsts.indexOf(inst);
    if (block === undefined || end < 0) return;
    let start = end;
    while (
      start > 0 && end - start < 256 &&
      this.ctx.instructionBlocks?.get(this.ctx.currentInsts[start - 1].addr) ===
        block
    ) start--;
    const values = recoverStackArguments(
      this.ctx.currentInsts.slice(start, end),
      pointer,
      count,
      this.ctx.callArgRecovery.archModel(),
    );
    return values?.map((value) => {
      if (value instanceof RegisterExpression) {
        return this.syscallRegisterValue(value.register.name, inst) ??
          new VarRefExpr([inst.addr, inst.endAddr], value.register.name);
      }
      return this.ctx.exprMapper.mapExpr(value);
    });
  }

  private resolveRegisterValueBefore(
    regName: string,
    before: IRInstruction,
  ): ExprNode | undefined {
    const idx = this.ctx.currentInsts.indexOf(before);
    if (idx < 0) return undefined;

    for (let i = idx - 1; i >= 0; i--) {
      const prev = this.ctx.currentInsts[i];
      if (
        this.ctx.instructionBlocks &&
        this.ctx.instructionBlocks.get(prev.addr) !==
          this.ctx.instructionBlocks.get(before.addr)
      ) return undefined;
      if (prev.isCall()) return undefined;
      if (instructionHasStateBarrier(prev)) return undefined;
      if (prev.opcode === IROpcode.Cmov) {
        const target = this.operandName(prev.operands?.[0]);
        if (!this.ctx.callArgRecovery.registerWriteDefines(target, regName)) {
          continue;
        }
        const parsed = this.parseConditionalMove(
          prev,
          [prev.addr, prev.endAddr],
        );
        if (parsed && this.conditionValueStillAvailable(parsed.value, i, idx)) {
          return parsed.value;
        }
        return undefined;
      }
      const effects = instructionExprs(prev);
      for (
        let effectIndex = effects.length - 1;
        effectIndex >= 0;
        effectIndex--
      ) {
        const effect = effects[effectIndex];
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (!(dst instanceof RegisterExpression)) continue;
        if (
          !this.ctx.callArgRecovery.registerWriteDefines(
            dst.register.name,
            regName,
          )
        ) {
          if (
            this.ctx.callArgRecovery.archModel().overlappingRegisters(regName)
              .has(dst.register.name)
          ) return undefined;
          continue;
        }

        // Adjacent word-sized push-immediate/pop is a complete register write.
        // Keep its stack effects in the AST; only recover the sampled literal.
        const push = this.ctx.currentInsts[i - 1];
        const arch = this.ctx.callArgRecovery.archModel();
        const block = this.ctx.instructionBlocks?.get(prev.addr);
        if (
          prev.mnemonic === "pop" && push?.mnemonic === "push" &&
          push.endAddr === prev.addr && block !== undefined &&
          this.ctx.instructionBlocks?.get(push.addr) === block &&
          !arch.isStackPointer(dst.register.name) &&
          arch.registerBitWidth(dst.register.name) ===
            arch.stackSlotSize() * 8 &&
          push.operands[0] instanceof IRConstant &&
          !instructionHasStateBarrier(push) &&
          instructionExprs(push).some((effect) => {
            if (
              !(effect instanceof AssignExpression) ||
              !(effect.dst instanceof MemoryExpression)
            ) return false;
            const memory = effect.dst.memref;
            return arch.isStackPointer(memory.base?.name) && !memory.index &&
              memory.size !== undefined &&
              memory.size * (memory.sizeUnit === "bytes" ? 8 : 1) ===
                arch.stackSlotSize() * 8;
          })
        ) {
          const value = exactInteger(push.operands[0].value);
          if (value !== undefined) {
            const bits = BigInt.asUintN(
              arch.registerBitWidth(dst.register.name),
              value,
            );
            return new ConstExpr(
              [push.addr, prev.endAddr],
              bits <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(bits)
                : bits as any,
            );
          }
        }

        if (
          isLeaMnemonic((prev as any).mnemonic || "") &&
          prev.operands?.length >= 2
        ) {
          const value = this.mapLeaSource(prev);
          return value && this.conditionValueStillAvailable(value, i, idx)
            ? value
            : undefined;
        }
        // Replaying a definition is valid only while its inputs retain their
        // values. In particular, never replay a self-update at a later cmov.
        const value = this.ctx.exprMapper.mapExpr(effect.src);
        return value && this.conditionValueStillAvailable(value, i, idx)
          ? value
          : undefined;
      }
    }
    return undefined;
  }

  private syscallRegisterValue(
    reg: string,
    inst: IRInstruction,
    numericOnly = false,
  ): ExprNode | undefined {
    const snapshot = this.ctx.argSnapshots?.get(inst.addr);
    if (!snapshot) return this.resolveRegisterValueBefore(reg, inst);
    const key = this.ctx.callArgRecovery.archModel().canonicalRegister(reg) ??
      reg;
    const value = snapshot.regs.get(key);
    if (!value) return undefined;
    const constant = syscallConstant(
      value,
      (name) => this.ctx.callArgRecovery.archModel().isZeroRegister(name),
    );
    if (constant) {
      return numericOnly
        ? new ConstExpr(
          [inst.addr, inst.endAddr],
          constant.constant.value as any,
        )
        : this.ctx.exprMapper.mapExpr(constant);
    }
    // A frozen machine-register expression may refer to storage rewritten
    // since the snapshot read. Keep its live ABI slot instead of moving it.
    if (numericOnly) {
      const literal = this.resolveRegisterValueBefore(reg, inst);
      return literal instanceof ConstExpr ? literal : undefined;
    }
    if (!(value instanceof RegisterExpression) || !value.register.entry) {
      return undefined;
    }
    const mapped = this.ctx.exprMapper.mapExpr(value);
    return mapped instanceof VarRefExpr &&
        !this.ctx.callArgRecovery.archModel().isRegister(mapped.name)
      ? mapped
      : undefined;
  }

  private stringReferencedBy(inst: IRInstruction): string | undefined {
    const direct = this.stringAt((inst as any).ptr);
    if (direct !== undefined) return direct;

    const refs = (inst as any).refs;
    if (Array.isArray(refs)) {
      for (const ref of refs) {
        const value = this.stringAt(ref?.addr);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  }

  private stringAt(addr: unknown): string | undefined {
    if (typeof addr !== "number") return undefined;
    const resolved = (this.ctx.r2 as any)?.getStringAt?.(addr);
    return typeof resolved?.string === "string" ? resolved.string : undefined;
  }

  private mapAssignment(
    inst: IRInstruction,
    range: AddrRange,
    assign?: AssignExpression,
  ): ExprStmtNode | AssignmentNode | ReturnNode | GotoNode | IfNode {
    const expr = assign ?? (inst.expr as AssignExpression);
    const dstExpr = expr.dst;
    const srcExpr = expr.src;

    // Detect pseudo-call: assignment to PC
    if (dstExpr instanceof RegisterExpression) {
      const dname = dstExpr.register.name;
      if (this.isProgramCounter(dname)) {
        const tailCall = this.tryMapTailCall(inst, range);
        if (tailCall) return tailCall;

        const callResult = this.tryMapPseudoCall(inst, srcExpr, range);
        if (callResult) return callResult;

        // Direct branch metadata remains authoritative when ESIL spells
        // its destination as PC plus a signed displacement.
        const target = this.constantJumpTarget(srcExpr) ??
          (inst.opcode === IROpcode.CJmp && Number.isSafeInteger(inst.jump)
            ? inst.jump
            : undefined);
        if (target !== undefined) {
          if (inst.opcode === IROpcode.CJmp) {
            const conditionalGoto = this.mapConditionalGoto(
              inst,
              range,
              target,
            );
            if (conditionalGoto) return conditionalGoto;
          } else {
            return new GotoNode(range, target);
          }
        } else if (inst.opcode === IROpcode.Jmp) {
          return this.mapEffect(
            inst,
            range,
            new SystemEffectExpression(
              "control",
              "indirect-jump",
              "all",
              [srcExpr],
            ),
          );
        }
      }
    }

    // Regular assignment
    const dst = this.ctx.exprMapper.mapAssignmentTarget(dstExpr);
    const src = this.mapLeaSource(inst) ?? this.ctx.exprMapper.mapExpr(srcExpr);
    return new AssignmentNode(range, dst, src);
  }

  /** Map LEA as an address computation instead of a memory load. */
  mapLeaSource(inst: IRInstruction): ExprNode | undefined {
    if (!isLeaMnemonic((inst as any).mnemonic || "")) {
      return undefined;
    }

    const str = this.stringReferencedBy(inst);
    if (str !== undefined) {
      return new ConstExpr([inst.addr, inst.endAddr], str);
    }

    const memory = inst.operands?.find((op) => op instanceof IRMemoryRef);
    if (!(memory instanceof IRMemoryRef)) return undefined;
    // `lea rdx, [rip + X]` names the absolute address end + X; keep the
    // flag/table name that address carries instead of `rip + X`.
    if (
      memory.base && !memory.index &&
      this.ctx.callArgRecovery.archModel().isProgramCounter(memory.base.name) &&
      typeof memory.offset === "number"
    ) {
      return this.ctx.exprMapper.mapExpr(
        new ConstantExpression(
          new IRConstant(inst.endAddr + memory.offset, 64),
        ),
      );
    }
    const mapped = this.ctx.exprMapper.mapOperand(memory) as ExprNode;
    if (mapped instanceof MemExpr) return mapped.expr;
    return new UnaryExpr(
      [inst.addr, inst.endAddr],
      UnaryOperator.AddressOf,
      mapped,
    );
  }

  private tryMapTailCall(
    inst: IRInstruction,
    range: AddrRange,
  ): ReturnNode | ExprStmtNode | undefined {
    if (inst.opcode !== IROpcode.Jmp) return undefined;

    const fnName = this.functionNameFromOperand(inst);
    if (!fnName || !inst.tailCall && !this.looksLikeFunctionName(fnName)) {
      return undefined;
    }
    if (this.jumpTargetsCurrentFunction(inst, fnName)) return undefined;

    const fact = this.callSiteFact(inst);
    const args = fact ? [...fact.args] : [];
    const call = this.buildCallNode(range, fnName, fact, args, inst.mnemonic);
    // A direct tail branch has a jump destination even without a CALL
    // xref. Keep it for symbol and argument-label lookup in the renderer.
    if (
      !call.callee && inst.expr instanceof AssignExpression &&
      inst.expr.src instanceof ConstantExpression
    ) {
      const target = Number(inst.expr.src.constant.value);
      if (
        Number.isSafeInteger(target) && target >= 0 &&
        (inst.jump === undefined || inst.jump === target ||
          // Analysis may follow a transparent operator() thunk to its
          // implementation. The encoded destination still names the functor.
          (this.ctx.r2?.getCPlusPlusFunctionAt?.(target) &&
            this.ctx.r2.getFunctionSummary?.(target)?.forwardTarget?.address ===
              inst.jump))
      ) call.targetAddr ??= target;
    }
    return call.doesNotReturn ||
        inst.objcDispatch?.signature?.result.name === "void" ||
        (this.ctx.currentFunctionReturnsVoid && (inst.forwardsEntryArguments ||
          (call.targetAddr !== undefined &&
            /^(?:cpp|c\+\+|cxx)$/i.test(this.ctx.r2?.getBinLang?.() ?? "") &&
            this.ctx.r2?.getCPlusPlusFunctionAt?.(call.targetAddr))))
      ? new ExprStmtNode(range, call)
      : new ReturnNode(range, call);
  }

  private constantJumpTarget(expr: IRExpression): number | undefined {
    if (expr instanceof ConstantExpression) {
      return Number(expr.constant.value);
    }
    return undefined;
  }

  private mapConditionalGoto(
    inst: IRInstruction,
    range: AddrRange,
    target: number,
  ): IfNode | undefined {
    const idx = this.ctx.currentInsts.indexOf(inst);
    if (idx < 0) return undefined;

    const gotoNode = new GotoNode(range, target);
    const condition = this.recoverBranchCondition(inst);
    if (condition) {
      return new IfNode(
        range,
        condition,
        new BlockNode(range, [gotoNode]),
      );
    }
    // Keep a decoded conditional transfer even when the ESIL supplied
    // only its destination. A missing predicate is never a constant.
    const predicate = inst.expr instanceof ConditionalEffectExpression
      ? inst.expr.condition
      : new UnknownValueExpression("branch condition", inst.addr);
    return new IfNode(
      range,
      this.ctx.exprMapper.mapExpr(predicate),
      new BlockNode(range, [gotoNode]),
    );
  }

  /** Recover operands at the branch's program point, without rereading
   * comparison inputs that changed after the flags were produced. */
  recoverBranchCondition(branch: IRInstruction): ExprNode | undefined {
    const insts = this.ctx.currentInsts;
    const index = insts.indexOf(branch);
    if (index < 0) return undefined;
    const recovery = new ConditionRecovery(
      insts,
      (op) => this.mapConditionOperand(branch, op),
      (a, b) => this.ctx.callArgRecovery.sameRegister(a, b),
    );
    if (!branch.branchPredicate && !branch.sourceCondition) {
      const chain = recovery.adjacentEquality(
        index,
        this.ctx.instructionBlocks,
      );
      if (chain) return chain;
    }
    const inherited = this.predecessorComparison(branch, recovery);
    if (inherited) return inherited;
    const fact = recovery.branchFactAt(index);
    if (fact) {
      const code = recovery.conditionCode(branch);
      const armResult = fact.cmpIdx < index &&
        (code === "eq" || code === "ne") &&
        this.armFlagResult(fact.cmp);
      let producerStart = fact.cmpIdx;
      let compound = false;
      if (fact.cmp.mnemonic?.toLowerCase() === "ccmp") {
        const previous = recovery.nearestCompareBefore(fact.cmpIdx);
        if (
          previous?.inst.opcode === IROpcode.Cmp &&
          this.parseCmp(previous.inst) &&
          !instructionHasStateBarrier(fact.cmp) && !fact.cmp.unlifted?.length
        ) {
          producerStart = previous.idx;
          compound = true;
        }
      }
      const between = insts.slice(producerStart + 1, index);
      const blocks = this.ctx.instructionBlocks;
      const block = blocks?.get(branch.addr);
      // The masked or decremented result supplies Z for Eq/Ne. Read its stored result
      // instead of replaying pre-operation inputs (which may already have
      // changed or have been loaded from memory).
      const arch = this.ctx.callArgRecovery.archModel();
      const readableResult = (reg: IRRegister): boolean =>
        arch.isRegister(reg.name) && arch.registerBank(reg.name) === "gpr" &&
        !arch.isZeroRegister(reg.name) && !arch.isProgramCounter(reg.name) &&
        [8, 16, 32, 64].includes(reg.size) &&
        reg.size === arch.registerBitWidth(reg.name);
      let storedZeroTest = !!armResult || fact.cmp.setsFlags &&
          fact.cmp.expr instanceof AssignExpression &&
          fact.cmp.expr.dst instanceof RegisterExpression &&
          readableResult(fact.cmp.expr.dst.register) &&
          fact.cmp.expr.src instanceof BinaryOpExpression &&
          (fact.cmp.expr.src.op === BinaryOperator.And ||
            (fact.cmp.mnemonic === "subs" && fact.cmp.endAddr === branch.addr &&
              fact.cmp.expr.src.op === BinaryOperator.Sub &&
              fact.cmp.expr.src.left instanceof RegisterExpression &&
              fact.cmp.expr.src.left.register.name ===
                fact.cmp.expr.dst.register.name)) &&
          [BinaryOperator.Eq, BinaryOperator.Ne].includes(fact.condition.op) &&
          fact.condition.right instanceof ConstExpr &&
          fact.condition.right.value === 0;
      let condition: ExprNode = fact.condition;
      let producerEffect = -1;
      if (
        storedZeroTest && fact.cmp.expr instanceof AssignExpression &&
        fact.cmp.expr.dst instanceof RegisterExpression
      ) {
        const written = fact.cmp.expr.dst.register;
        const operand = fact.cmp.operands?.[0];
        const validView = operand instanceof IRRegister &&
          readableResult(operand) &&
          arch.sameRegister(written.name, operand.name) &&
          written.size >= operand.size;
        const result = validView ? operand : written;
        producerEffect = instructionExprs(fact.cmp).indexOf(fact.cmp.expr);
        storedZeroTest = producerEffect >= 0 &&
          (!(operand instanceof IRRegister) || validView);
        const range: AddrRange = [branch.addr, branch.endAddr];
        let stored = this.storedResult(result, range, !!armResult);
        // Alias normalization may spell a low view using its wider storage.
        // Retain the actual flag-producing width even after that rewrite.
        if (result.size < written.size) {
          stored = new BinaryExpr(
            range,
            BinaryOperator.And,
            stored,
            new ConstExpr(range, Number((1n << BigInt(result.size)) - 1n)),
          );
        }
        condition = new BinaryExpr(
          range,
          fact.condition.op,
          stored,
          new ConstExpr([branch.addr, branch.endAddr], 0),
        );
      }
      const memoryRead = someAst(
        condition,
        (node) =>
          node instanceof MemExpr || node instanceof ArrayAccessExpr ||
          node instanceof MemberAccessExpr ||
          node instanceof VarRefExpr &&
            !this.ctx.callArgRecovery.archModel().isRegister(node.name),
      );
      const writesMemory = (effect: IRExpression): boolean =>
        effect instanceof AssignExpression &&
          (effect.dst instanceof MemoryExpression ||
            (effect.dst as unknown) instanceof IRMemoryRef) ||
        effect instanceof ConditionalEffectExpression &&
          [effect.condition, ...effect.whenTrue, ...effect.whenFalse].some(
            writesMemory,
          );
      if (
        !instructionHasStateBarrier(insts[producerStart]) &&
        !insts[producerStart].unlifted?.length &&
        !between.some((inst) =>
          !(compound && inst === fact.cmp) && (
            instructionHasStateBarrier(inst) || inst.unlifted?.length ||
            inst.isCall() || inst.isJump() || inst.isReturn() ||
            inst.setsFlags ||
            inst.opcode === IROpcode.Cmp ||
            this.writtenRegisters(inst).some((name) =>
              this.ctx.callArgRecovery.isFlagRegister(name)
            )
          )
        ) &&
        (fact.cmpIdx === index || compound || storedZeroTest ||
          this.parseCmp(fact.cmp) !== undefined ||
          /^v[sc]$/.test(recovery.conditionCode(branch) ?? "")) &&
        !(memoryRead &&
          between.some((inst) => instructionExprs(inst).some(writesMemory))) &&
        (!blocks ||
          block !== undefined &&
            insts.slice(producerStart, index).every((inst) =>
              blocks.get(inst.addr) === block
            )) &&
        !this.readsRewrittenBefore(
          condition,
          insts,
          producerStart,
          producerEffect,
          index,
        )
      ) {
        return condition;
      }
    }
    return branch.expr instanceof ConditionalEffectExpression
      ? this.ctx.exprMapper.mapExpr(branch.expr.condition)
      : undefined;
  }

  // A three-way comparison often branches twice on one CMP. The second
  // branch may be far away in address order even when no instruction has
  // executed on that edge. Only reuse flags through a single incoming edge.
  private predecessorComparison(
    branch: IRInstruction,
    recovery: ConditionRecovery,
  ): ExprNode | undefined {
    const current = this.ctx.basicBlocks?.get(branch.addr);
    if (
      !current || current.instructions[0] !== branch ||
      current.predecessors.size !== 1 ||
      branch.branchPredicate || branch.sourceCondition ||
      branch.opcode !== IROpcode.CJmp
    ) return;
    const [pred] = current.predecessors;
    const first = pred.instructions.at(-1), cmp = pred.instructions.at(-2);
    const flagBranch = (i: IRInstruction) =>
      i.opcode === IROpcode.CJmp &&
      /^(?:b\.?|j)(?:eq|ne|ge|le|gt|lt|g|l|e|z|nz)$/.test(i.mnemonic ?? "") &&
      !i.setsFlags && !i.unlifted?.length && !instructionHasStateBarrier(i);
    if (
      !first || !cmp || !flagBranch(first) || !flagBranch(branch) ||
      cmp.mnemonic !== "cmp" || cmp.opcode !== IROpcode.Cmp ||
      cmp.endAddr !== first.addr || cmp.unlifted?.length ||
      instructionHasStateBarrier(cmp) ||
      cmp.operands.length !== 2 || !(cmp.operands[0] instanceof IRRegister) ||
      !(cmp.operands[1] instanceof IRRegister ||
        cmp.operands[1] instanceof IRConstant)
    ) return;
    return recovery.conditionFromConsumer(branch, cmp);
  }

  mapConditionOperand(branch: IRInstruction, op: IROperand): ExprNode {
    const regName = this.operandName(op);
    if (!regName || !this.ctx.callArgRecovery.archModel().isRegister(regName)) {
      return this.ctx.exprMapper.mapOperand(op);
    }

    const idx = this.ctx.currentInsts.indexOf(branch);
    if (idx < 0) return this.ctx.exprMapper.mapOperand(op);

    for (let i = idx - 1; i >= 0; i--) {
      const prev = this.ctx.currentInsts[i];
      const blocks = this.ctx.instructionBlocks;
      if (
        blocks &&
        (blocks.get(branch.addr) === undefined ||
          blocks.get(prev.addr) !== blocks.get(branch.addr))
      ) break;
      if (
        instructionHasStateBarrier(prev) || prev.unlifted?.length ||
        prev.isJump() || prev.isReturn()
      ) break;
      if (this.writesRegisterView(prev, regName)) break;
      if (prev.opcode === IROpcode.Call || prev.isCall()) {
        const call = this.mapCallExpr(prev, [prev.addr, prev.endAddr]);
        const arch = this.ctx.callArgRecovery.archModel();
        const storage = call.returnStorage ??
          arch.returnStorageForType(call.typeInfo);
        if (
          !storage || !arch.sameRegister(storage, regName) ||
          call.typeInfo?.size &&
            call.typeInfo.size !== arch.registerBitWidth(regName) ||
          this.readsRewrittenBefore(
            call,
            this.ctx.currentInsts,
            i,
            instructionExprs(prev).length - 1,
            idx,
          )
        ) break;
        return call;
      }
    }
    return this.ctx.exprMapper.mapOperand(op);
  }

  private functionNameFromOperand(inst: IRInstruction): string | undefined {
    const resolved = (inst as any).callTarget;
    if (typeof resolved === "string" && resolved) return resolved;
    const displayOperands = (inst as any).displayOperands;
    const operand = Array.isArray(displayOperands) && displayOperands.length > 0
      ? displayOperands[0]
      : inst.operands?.[0];
    if (!operand) return undefined;
    const name = operand.toString?.() ?? String(operand);
    return name || undefined;
  }

  private looksLikeFunctionName(name: string): boolean {
    return /^(?:sym\.|dbg\.|fcn\.|sub\.)/.test(name) &&
      !/^sym\.func\.[0-9a-f]+$/i.test(name);
  }

  private jumpTargetsCurrentFunction(
    inst: IRInstruction,
    fnName: string,
  ): boolean {
    const target = this.jumpTargetAddress(inst, fnName);
    return typeof target === "number" &&
      this.ctx.currentInsts.some((candidate) => candidate.addr === target);
  }

  private jumpTargetAddress(
    inst: IRInstruction,
    fnName: string,
  ): number | undefined {
    const op = inst.operands?.[0] as any;
    const value = op?.value ?? op?.constant?.value;
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);

    const match = fnName.match(/^(?:fcn|sub)\.0*([0-9a-f]+)$/i);
    if (match) return parseInt(match[1], 16);
    return undefined;
  }

  private isProgramCounter(name: string): boolean {
    return this.ctx.callArgRecovery.isProgramCounter(name);
  }

  private tryMapPseudoCall(
    inst: IRInstruction,
    srcExpr: IRExpression,
    range: AddrRange,
  ): ExprStmtNode | undefined {
    const isSrcRegOrMem = srcExpr instanceof RegisterExpression ||
      srcExpr instanceof MemoryExpression;
    const mnemonic = (inst as any).mnemonic as string | undefined;
    const isCallByMnemonic = typeof mnemonic === "string" &&
      isCallMnemonic(mnemonic);
    const isCallInsn = inst.isCall() || isCallByMnemonic;

    // BR writes PC without linking. A verified tail call was handled
    // above. A register operand alone cannot turn a dispatch into a call.
    if (
      inst.opcode === IROpcode.Jmp && mnemonic === "br" &&
      srcExpr instanceof RegisterExpression &&
      /^x\d+$/.test(srcExpr.register.name)
    ) {
      return;
    }
    if (!isCallInsn && !isSrcRegOrMem) return undefined;

    let targetAddr: number | undefined;
    if (srcExpr instanceof ConstantExpression) {
      targetAddr = Number(srcExpr.constant.value as any);
    }

    let fnName = targetAddr ? this.ctx.r2?.getNameAt?.(targetAddr) : null;

    // r2 mis-decodes and front-truncates Swift call targets (`...VyAE...`
    // reads as closure.thunk()); the mangled name carries the entity path.
    if (targetAddr) {
      const swiftName = swiftNameFromMangled(
        this.ctx.r2?.getMangledName?.(targetAddr),
      );
      if (swiftName) fnName = swiftName;
    }

    // Fallback: use operand if available
    if (!fnName) {
      const displayOperands = (inst as any).displayOperands;
      const o0 = Array.isArray(displayOperands) && displayOperands.length > 0
        ? displayOperands[0]
        : inst.operands?.[0];
      const o0s = o0?.toString?.() ?? String(o0);
      if (o0s && !/^0x[0-9a-f]+$/i.test(o0s)) fnName = o0s;
    }

    if (!fnName && targetAddr) {
      fnName = `sub_0x${targetAddr.toString(16)}`;
    }

    const fact = this.callSiteFact(inst);
    const args = fact ? [...fact.args] : [];
    const callNode = this.buildCallNode(
      range,
      fnName || "<unknown>",
      fact,
      args,
      inst.mnemonic,
    );

    this.log.info(
      `pseudo-call at 0x${inst.addr.toString(16)} -> ${
        fnName || "<unknown>"
      } args=${args.length}`,
    );
    return new ExprStmtNode(range, callNode);
  }

  private mapCallInstruction(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode {
    return new ExprStmtNode(range, this.mapCallExpr(inst, range));
  }

  private annotateCallWithType(
    callNode: CallExpr,
    fnName: string,
    args: ExprNode[],
  ): void {
    try {
      const coreFoundation = coreFoundationCallInfo(fnName);
      if (coreFoundation) {
        const pointerBits = this.ctx.callArgRecovery.archModel()
          .stackSlotSize() * 8;
        const retType = coreFoundationTypeInfo(
          coreFoundation.returnType,
          pointerBits,
        );
        if (retType) this.setCallReturnType(callNode, retType);
        for (
          let index = 0;
          index <
            Math.min(callNode.args.length, coreFoundation.parameters.length);
          index++
        ) {
          const argType = coreFoundationTypeInfo(
            coreFoundation.parameters[index].type,
            pointerBits,
          );
          if (argType) callNode.args[index].typeInfo = argType;
        }
        if (
          !coreFoundation.variadic &&
          callNode.args.length > coreFoundation.argumentCount
        ) {
          callNode.args = callNode.args.slice(0, coreFoundation.argumentCount);
        }
        return;
      }

      const jni = jniDispatchCallInfo(fnName);
      if (jni) {
        const pointerBits = this.ctx.callArgRecovery.archModel()
          .stackSlotSize() * 8;
        const retType = jniTypeInfo(jni.returnType, pointerBits);
        if (retType) this.setCallReturnType(callNode, retType);
        for (
          let index = 0;
          index < Math.min(callNode.args.length, jni.parameters.length);
          index++
        ) {
          const argType = jniTypeInfo(
            jni.parameters[index].type,
            pointerBits,
          );
          if (argType) callNode.args[index].typeInfo = argType;
        }
        if (!jni.variadic && callNode.args.length > jni.argumentCount) {
          callNode.args = callNode.args.slice(0, jni.argumentCount);
        }
        return;
      }

      const java = parseJavaMethodDescriptor(fnName);
      if (java) {
        const retType = this.parseCType(java.returnType);
        if (retType) this.setCallReturnType(callNode, retType);
        (callNode as any).javaType = java.returnType;
        // A non-static Dalvik invoke has an explicit receiver before the JVM
        // descriptor parameters. Preserve the complete register list; only
        // add types where the descriptor establishes an exact correspondence.
        const kind = String(callNode.callKind || "").toLowerCase();
        const offset = kind.includes("static") ? 0 : 1;
        for (
          let index = 0;
          index < java.parameterTypes.length &&
          index + offset < callNode.args.length;
          index++
        ) {
          const type = this.parseCType(java.parameterTypes[index]);
          if (type) callNode.args[index + offset].typeInfo = type;
        }
        return;
      }

      const csharp = parseCSharpMethodSignature(fnName);
      if (csharp) {
        const isAllocation = String(callNode.callKind || "").toLowerCase() ===
          "newobj";
        const sourceType = isAllocation ? csharp.owner : csharp.returnType;
        const retType = this.parseCType(sourceType);
        if (retType) this.setCallReturnType(callNode, retType);
        (callNode as any).csharpType = sourceType;
        const offset = csharp.isInstance &&
            String(callNode.callKind || "").toLowerCase() !== "newobj"
          ? 1
          : 0;
        for (
          let index = 0;
          index < csharp.parameters.length &&
          index + offset < callNode.args.length;
          index++
        ) {
          const type = this.parseCType(
            csharpSourceType(csharp.parameters[index].type),
          );
          if (type) callNode.args[index + offset].typeInfo = type;
        }
        return;
      }

      const ftype = callNode.functionSummary?.allocationWrapper
        ? allocationSignature
        : this.ctx.r2?.getFunctionType?.(fnName);
      if (!ftype || typeof ftype !== "object") return;
      const isObjCMessage = isObjectiveCMessageSend(fnName);

      if (ftype.name) callNode.func = ftype.name;
      const retType = this.parseCType(ftype.ret ?? ftype.returnType);
      if (retType) this.setCallReturnType(callNode, retType);
      if (ftype.reflowInferredSignature) return;

      if (Array.isArray(ftype.args) && args?.length > 0) {
        for (let k = 0; k < Math.min(args.length, ftype.args.length); k++) {
          const at = this.parseCType(ftype.args[k].type);
          const aexpr = args[k];
          if (aexpr?.kind === AstKind.VarRef || aexpr?.kind === AstKind.Const) {
            (aexpr as any).typeInfo = at;
          }
        }
        // The recovered prototype fixes the arity for non-variadic
        // functions; drop over-recovered trailing arguments. An EMPTY
        // parameter list is K&R-style "unspecified" (the type database
        // carries `void __cxa_throw()` for several runtime helpers), so it
        // must not erase recovered arguments.
        const variadic = callNode.functionSummary?.variadic ||
          ftype.args.some(isVariadicParameter);
        if (
          !isObjCMessage && !variadic && !ftype.reflowInferredSignature &&
          ftype.args.length > 0 &&
          callNode.args.length > ftype.args.length
        ) {
          callNode.args = callNode.args.slice(0, ftype.args.length);
        }
      }
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
  }

  private parseCType(ts: string | undefined): TypeInfo | undefined {
    const type = this.ctx.r2?.parseCType?.(ts) ?? typeInfoFromCType(ts);
    const pointerBits = this.ctx.callArgRecovery.archModel().stackSlotSize() *
      8;
    const normalize = (value: TypeInfo): void => {
      if (
        value.isPointer ||
        /^(?:size_t|ssize_t|uintptr_t|intptr_t|ptrdiff_t)$/.test(value.name) ||
        pointerBits === 32 &&
          /^(?:(?:signed|unsigned) )?long(?: int)?$/.test(value.name)
      ) value.size = pointerBits;
      if (value.underlyingType) normalize(value.underlyingType);
    };
    if (type) normalize(type);
    return type;
  }

  private setCallReturnType(call: CallExpr, type: TypeInfo): void {
    call.typeInfo = type;
    call.returnStorage = this.ctx.callArgRecovery.archModel()
      .returnStorageForType(type);
  }
}
