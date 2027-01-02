import { snapshotBefore } from "../passes/DefinitionState.ts";
import {
  inputsChanged,
  localRegion,
  registerWriteIndex,
  writesMemory,
} from "../analysis/RegisterInputs.ts";
import { isInlineSyscall, syscallArgumentVector } from "../arch/Syscalls.ts";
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
  isPlainValue,
  memoryBitWidth,
  MemoryExpression,
  memoryReference,
  OpaqueValueExpression,
  operandLiteral,
  operandName,
  RegisterExpression,
  someIRExpression,
  someRegisterWrite,
  storeFromOperands,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
  UnknownValueExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import { TypeInfo } from "../ir/IR.ts";
import {
  type AnalyzedSignature,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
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
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  BinaryOperator,
  type StackArgumentLayout,
  UnaryOperator,
} from "../ir/IRTypes.ts";
import { truncateInteger } from "../ast/Integer.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";
import {
  fixedStorage,
  sameMemoryAddress,
  sameRegisterRead,
  sameStorage,
} from "../ir/Storage.ts";

import { typeInfoFromCType, typeShape } from "../types/CTypeParser.ts";
import { Logger } from "../utils/Logger.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import { type AnalysisOptions, GlobalConfig } from "../utils/Config.ts";
import { allocationSignature } from "../analysis/AllocationWrapper.ts";
import { swiftNameFromMangled } from "../semantics/SwiftMangling.ts";
import {
  addressOperand,
  ComparisonKind,
  conditionCodeFact,
  conditionCodeToOperator,
  flagComparison,
  flagResultRegister,
  isConditionalCompare,
  selectComparison,
  selectConditionCode,
  selectOperands,
  stackLiteral,
} from "../arch/Instructions.ts";
import {
  containsCall,
  exceedsInlineBudget,
  machineReads,
  replaceVariableReads,
  variableReadNames,
  variableReads,
} from "../ast/AstTraversal.ts";
import { ExprMapper } from "./ExprMapper.ts";
import { CallArgRecovery } from "./CallArgRecovery.ts";
import { CallSiteFact } from "./CallSiteFact.ts";
import {
  type BranchConditionFact,
  ConditionRecovery,
  flagInput,
  floatComparison,
  integerComparison,
  overflowCondition,
  predecessorCompare,
  preservesConditionFlags,
} from "../analysis/ConditionRecovery.ts";
import { isObjectiveCMessageSend } from "../semantics/ObjectiveCMessage.ts";
import {
  coreFoundationCallInfo,
  coreFoundationTypeInfo,
} from "../semantics/CoreFoundation.ts";
import { jniDispatchCallInfo, jniTypeInfo } from "../semantics/JNI.ts";
import {
  logicalArgs,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import {
  csharpSourceType,
  managedReceiverSlots,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";
import {
  functionParameterForRegister,
  type LocatedFunctionParameter,
} from "../analysis/FunctionParameterStorage.ts";
import { linuxSyscallParameterTypes } from "../semantics/LinuxSyscalls.ts";
import { mapHermesInstruction } from "../semantics/Hermes.ts";
import { foldIntegerExpression } from "../ir/ConstantFolding.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";
import {
  recoverStackArguments,
  STACK_ARGUMENT_SCAN_LIMIT,
} from "../analysis/StackArguments.ts";
import {
  dalvikStoreTarget,
  dalvikTypeInfo,
  isDalvikStore,
  parseDalvikOp,
} from "../semantics/Dalvik.ts";

// ESIL can save inputs for the other flags before writing a difference.
// The final subtraction still determines Z. Read its register once and
// leave the captured operands and their loads at the producer.
function finalAfterCaptures(inst: IRInstruction) {
  const effects = instructionExprs(inst);
  return effects.at(-1) === inst.expr &&
    effects.slice(0, -1).every((e) =>
      e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
      e.dst.register.temporary && isPlainValue(e.src)
    );
}

/**
 * Context for instruction mapping
 */
export interface InstructionMapperContext {
  options?: Pick<AnalysisOptions, "callables" | "syscalls">;
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  instructionBlocks?: ReadonlyMap<number, number>;
  basicBlocks?: ReadonlyMap<number, IRBasicBlock>;
  functionEntry?: number;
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
  private get arch() {
    return this.ctx.callArgRecovery.archModel();
  }

  private log = new Logger("InstructionMapper");
  private inPlaceDepth = 0;
  private ctx: InstructionMapperContext;
  private writes?: ReturnType<typeof registerWriteIndex>;

  private registerWrites() {
    const { currentInsts, instructionBlocks: blocks } = this.ctx;
    return this.writes ??= registerWriteIndex(
      currentInsts,
      this.arch,
      { blocks },
    );
  }

  constructor(ctx: InstructionMapperContext) {
    this.ctx = ctx;
  }

  updateContext(ctx: Partial<InstructionMapperContext>): void {
    this.writes = undefined;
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
    if (inst.sourceStatement === null) return [];
    if (inst.foldedInto !== undefined) return [];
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
          !this.arch.isProgramCounter(effect.dst.register.name))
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
      inst.opcode !== IROpcode.Call;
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
      if (inst.expr.output) {
        const dst = inst.expr.output;
        return new AssignmentNode(
          range,
          new VarRefExpr(range, dst.name, TypeInfo.integer(dst.size, false)),
          this.ctx.exprMapper.mapExpr(inst.expr),
        );
      }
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
        stringByteLength: inst.ptrsize,
        isAsyncFunction: this.ctx.isAsyncFunction,
      });
      if (hermes === null) return undefined;
      if (hermes) return hermes;
    }

    // Return instruction
    if (inst.isReturn()) {
      if (inst.sourceReturn !== undefined) {
        return new ReturnNode(range, inst.sourceReturn ?? undefined);
      }
      const dalvikReturn = this.mapDalvikReturn(inst, range);
      if (dalvikReturn) return dalvikReturn;
      const retExpr = this.ctx.currentFunctionReturnsVoid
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
    const condition = inst.sourceCondition;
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
      const expr = this.mapCallExpr(inst, range);
      const storage = this.callSiteFact(inst)?.materializeResult;
      if (storage && !inst.conditionalCall && expr.typeInfo?.name !== "void") {
        return new AssignmentNode(
          range,
          new VarRefExpr(range, storage, expr.typeInfo),
          expr,
        );
      }
      const call = new ExprStmtNode(range, expr);
      if (!inst.conditionalCall) return call;
      return new IfNode(
        range,
        this.ctx.exprMapper.mapExpr(inst.conditionalCall),
        new BlockNode(range, [call]),
      );
    }

    if (inst.opcode === IROpcode.Cmov && instructionExprs(inst).length <= 1) {
      const result = this.mapConditionalMove(inst, range, true);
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
        // A conditional return transfers to the saved link only on the
        // taken edge. The fallthrough may replace the return register.
        if (
          inst.opType === "cret" && inst.expr.whenTrue.length === 1 &&
          !inst.expr.whenFalse.length &&
          branch.src instanceof RegisterExpression &&
          this.arch.isLinkRegister(branch.src.register.name)
        ) {
          const value = this.ctx.currentFunctionReturnsVoid
            ? undefined
            : this.findReturnExpr(bb, idx);
          if (value || this.ctx.currentFunctionReturnsVoid) {
            return new IfNode(
              range,
              this.ctx.exprMapper.mapExpr(inst.expr.condition),
              new BlockNode(range, [new ReturnNode(range, value)]),
            );
          }
        }
        const mapped = this.mapAssignment(inst, range, branch);
        if (mapped instanceof IfNode) return mapped;
      }
      return this.mapConditionalEffect(inst, range, inst.expr);
    }

    // Assignment (may be PC-assign call)
    if (inst.expr instanceof AssignExpression) {
      return this.mapAssignment(inst, range);
    }

    // Fallback: wrap expression as statement
    if (inst.expr) {
      return new ExprStmtNode(range, this.ctx.exprMapper.mapExpr(inst.expr));
    }

    const store = storeFromOperands(inst);
    if (store) return this.mapAssignment(inst, range, store);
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
        this.arch.isProgramCounter(dst.register.name)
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
      this.dalvik = this.ctx.r2?.getBinLang?.() === "dalvik";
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
    const flat = this.registerWrites().position(inst);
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
    const op = parseDalvikOp(inst.disasm);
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
    if (!next) return;
    const moveResult = parseDalvikOp(next.disasm);
    if (moveResult?.kind !== "move-result") return undefined;
    const call = this.mapCallExpr(inst, range);
    next.foldedInto = inst.addr;
    const target = new VarRefExpr(range, moveResult.dst, call.typeInfo);
    target.javaType = call.javaType;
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
    const op = parseDalvikOp(inst.disasm);
    if (!op) return undefined;

    if (op.kind === "cmp") {
      // `cmp-long v0, a, b; if-lez v0` is one source comparison; the branch
      // condition is recovered from the compare's inputs, so the compare
      // statement itself must not survive as a dead temporary.
      const next = this.nextInstruction(inst, bb, idx);
      const tested = String(next?.disasm || "").match(
        /^if-(?:eq|ne|lt|ge|gt|le)z\s+([vp]\d+)/i,
      )?.[1];
      if (next && tested === op.dst) {
        inst.foldedInto = next.addr;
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
      const cast = new CastExpr(range, type, value);
      cast.javaType = type.name;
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
      if (!next) return;
      const moveResult = parseDalvikOp(next.disasm);
      if (moveResult?.kind === "move-result") {
        next.foldedInto = inst.addr;
        const literal = this.ctx.exprMapper.mapExpr(expr.src);
        const target = new VarRefExpr(range, moveResult.dst, literal.typeInfo);
        target.javaType = literal.javaType;
        return new AssignmentNode(range, target, literal);
      }
    }

    return undefined;
  }

  // x86 ESIL guards the flag updates for a zero shift count. Once only
  // the register result remains, shifting by zero already preserves it.
  private unguardedShift(
    inst: IRInstruction,
    effect: ConditionalEffectExpression,
  ): AssignExpression | undefined {
    const [write] = effect.whenTrue;
    if (
      effect.whenFalse.length || effect.whenTrue.length !== 1 ||
      !(write instanceof AssignExpression) ||
      !(write.dst instanceof RegisterExpression) ||
      !(write.src instanceof BinaryOpExpression)
    ) return;
    const { dst, src } = write;
    const bits = dst.register.size;
    const arithmetic = src.op === BinaryOperator.Sar && inst.mnemonic === "sar";
    let input = src.left;
    if (
      arithmetic && input instanceof BinaryOpExpression &&
      input.op === BinaryOperator.SignExt &&
      input.right instanceof ConstantExpression &&
      Number(input.right.constant.value) === bits
    ) input = input.left;
    if (
      (bits !== 32 && bits !== 64) ||
      !(src.op === BinaryOperator.Shl &&
          (inst.mnemonic === "shl" || inst.mnemonic === "sal") ||
        src.op === BinaryOperator.Shr && inst.mnemonic === "shr" ||
        arithmetic &&
          (input !== src.left || bits === 64 ||
            src.integer?.operandBits === bits)) ||
      !sameIRValue(dst, input) || !sameIRValue(effect.condition, src.right)
    ) return;
    const count = src.right;
    if (
      !(count instanceof BinaryOpExpression) || count.op !== BinaryOperator.And
    ) return;
    const [mask, reg] = count.left instanceof ConstantExpression
      ? [count.left, count.right]
      : [count.right, count.left];
    if (
      !(mask instanceof ConstantExpression) ||
      !(reg instanceof RegisterExpression) ||
      reg.register.name !== "cl" || Number(mask.constant.value) !== bits - 1
    ) return;
    return new AssignExpression(
      dst,
      new BinaryOpExpression(
        src.op,
        input,
        count,
        integerSemantics(bits, arithmetic),
      ),
    );
  }

  private mapConditionalEffect(
    inst: IRInstruction,
    range: AddrRange,
    effect: ConditionalEffectExpression,
  ): IfNode | AssignmentNode | ExprStmtNode | ReturnNode | GotoNode {
    const shift = this.unguardedShift(inst, effect);
    if (shift) return this.mapAssignment(inst, range, shift);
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
        this.arch.isProgramCounter(dst.register.name);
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
        this.arch.isFlagRegister(dst.register.name);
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
        this.arch.primaryReturnRegisterName();
      return primary
        ? this.ctx.exprMapper.mapOperand(new IRRegister(primary, 64))
        : undefined;
    }

    // The block-local scan misses producers when the ret sits alone in
    // its block (e.g. a checked add followed by a guarded return).
    // Fall back to the flattened list, but stop at any control flow —
    // beyond a branch the producer may belong to a different path.
    const ret = bb.instructions[idx];
    const flatIdx = this.registerWrites().position(ret);
    if (flatIdx < 0) return undefined;
    if (
      !this.ctx.instructionBlocks && bb.instructions !== this.ctx.currentInsts
    ) {
      const scanned = this.returnExprFromScan(this.ctx.currentInsts, flatIdx);
      if (scanned) return scanned;
    }
    const primary = this.ctx.currentFunctionReturnStorage ??
      this.arch.primaryReturnRegisterName();
    const arch = this.arch;
    const incoming = snapshotBefore(this.ctx.argSnapshots, ret)?.regs;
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
  ): ExprNode | undefined {
    const resultRegisters = this.arch.returnValueRegisters();
    const multi = this.ctx.multiRegisterReturn;
    if (multi && resultRegisters.length >= multi.registerCount) {
      const parts = resultRegisters.slice(0, multi.registerCount).map((reg) =>
        this.returnRegisterExprFromScan(reg, insts, idx)
      );
      if (parts.every((part) => part !== undefined)) {
        const combined = multi.combine(parts as ExprNode[]);
        if (combined) return combined;
      }
    }

    const primary = this.ctx.currentFunctionReturnStorage ?? resultRegisters[0];
    if (primary) {
      return this.returnRegisterExprFromScan(primary, insts, idx, true);
    }
  }

  private returnRegisterExprFromScan(
    readRegister: string,
    insts: IRInstruction[],
    idx: number,
    allowCallResult = false,
  ): ExprNode | undefined {
    const arch = this.arch;
    const matches = (name?: string) =>
      arch.registerWriteDefines(name, readRegister);
    const local = localRegion(insts, idx, this.ctx.instructionBlocks);
    for (let j = idx - 1; j >= 0; j--) {
      const prev = insts[j];
      if (!local(prev)) break;
      if (allowCallResult && this.isSyscallInstruction(prev)) {
        const statement = this.mapSyscall(prev, [prev.addr, prev.endAddr]);
        if (
          statement instanceof ExprStmtNode &&
          statement.expr instanceof CallExpr && statement.expr.doesNotReturn
        ) return undefined;
        const convention = this.ctx.r2?.getSyscallConvention?.();
        return convention?.returnRegister &&
            this.arch.sameRegister(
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
      if (prev.isCall()) {
        if (
          prev.preservedRegisters &&
          arch.isPreservedByCall(
            prev,
            readRegister,
          )
        ) continue;
        if (!allowCallResult || !prev.canReplayCall()) return undefined;
        const call = this.mapCallExpr(prev, [prev.addr, prev.endAddr]);
        const storage = call.returnStorage ??
          arch.returnStorageForType(
            call.typeInfo,
          );
        // A profile can name the full physical result register even when the
        // signature proves a narrow scalar result (int in x0, read as w0).

        const category = typeShape(call.typeInfo)?.scalar?.category;
        const bank = arch.registerBank(readRegister);
        const typedView = storage &&
          arch.sameRegister(storage, readRegister) && call.typeInfo &&
          call.typeInfo.size === arch.registerBitWidth(readRegister) &&
          ((bank === "gpr" && !call.typeInfo.isPointer &&
            ["integer", "character", "boolean"].includes(category || "")) ||
            bank === "fpu" && category === "floating");
        if (!storage || !(matches(storage) || typedView)) return;
        if (
          this.readsRewrittenBefore(
            call,
            insts,
            j,
            instructionExprs(prev).length - 1,
            idx,
          )
        ) return this.liveRegister([prev.addr, prev.endAddr], readRegister);
        return call;
      }
      if (prev.opcode === IROpcode.Cmov) {
        const target = operandName(prev.operands?.[0]);
        if (!matches(target)) {
          if (
            target && arch
              .registerViews(readRegister).has(target)
          ) return undefined;
          continue;
        }
        const parsed = this.mapConditionalMove(
          prev,
          [prev.addr, prev.endAddr],
        );
        if (parsed?.value instanceof ConditionalExpr) {
          // Selects can overwrite the register whose earlier value supplied
          // their condition. Resolve that read at the producer, just as for
          // an arithmetic in-place update, before moving it into a return.
          const destination = new IRRegister(
            target!,
            arch.registerBitWidth(target!),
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
        effects.some((effect) =>
          effect instanceof ConditionalEffectExpression
        ) &&
        this.writesRegisterView(prev, readRegister)
      ) {
        return this.ctx.exprMapper.mapOperand(
          new IRRegister(
            readRegister,
            arch.registerBitWidth(readRegister),
          ),
        );
      }
      for (let e = effects.length - 1; e >= 0; e--) {
        const effect = effects[e];
        if (
          !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof RegisterExpression)
        ) continue;
        const dst = effect.dst;
        const rname = dst.register.name;
        if (!matches(rname)) {
          if (arch.registerViews(readRegister).has(rname)) return;
          continue;
        }
        if (
          allowCallResult && effect.src instanceof RegisterExpression &&
          !this.arch.sameRegister(
            rname,
            effect.src.register.name,
          )
        ) {
          // Keep the destination live if the call result was copied here.
          const name = effect.src.register.name;
          const writes = this.registerWrites();
          const producer = writes.call(name, writes.position(prev));
          const storage = producer >= 0 &&
            this.callSiteFact(this.ctx.currentInsts[producer])?.returnStorage;
          if (storage && arch.sameRegister(storage, name)) {
            return this.ctx.exprMapper.mapOperand(dst.register);
          }
        }
        // A missing value belongs to the instruction that produced it.
        // Replaying the expression would create a second unknown at return.
        if (
          someIRExpression(
            effect.src,
            (e) => e instanceof UnknownValueExpression,
          )
        ) {
          return this.ctx.exprMapper.mapOperand(dst.register);
        }
        // Map at the producer's program point: scanning back from the ret
        // itself would see epilogue register restores (e.g. "ldp x20, x19")
        // and lose constant bases such as adrp page addresses.
        const mapped = this.ctx.exprMapper.atInstruction(
          prev,
          () => this.ctx.exprMapper.mapExpr(effect.src),
        );
        // Inlining a producer whose inputs are rewritten before the return
        // (`eax = ebx; ebx = swap; ret`) would read the new values: keep
        // the register, its assignment statement carries the value.
        if (this.readsRewrittenBefore(mapped, insts, j, e, idx)) {
          return this.ctx.exprMapper.mapOperand(dst.register);
        }
        // A floating result converted from a raw integer register reads
        // better as the variable its assignment statement already named.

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
    value: ExprNode | ExprNode[],
    insts: IRInstruction[],
    from: number,
    effectIdx: number,
    until: number,
    slot?: IRMemoryRef,
  ): boolean {
    const arch = this.arch;
    let hardware = false, call = false, memory = false;
    const reads = machineReads(value, arch, "all", (node) => {
      if (node instanceof CallExpr) call = true;
      if (node instanceof MemExpr && node.hardwareRegister) hardware = true;
      if (
        node instanceof MemExpr || node instanceof ArrayAccessExpr ||
        node instanceof MemberAccessExpr ||
        node instanceof VarRefExpr && !arch.isRegister(node.name)
      ) memory = true;
    }).filter((name) => arch.isRegister(name));
    if (slot?.base) reads.push(slot.base.name);
    return hardware ||
      inputsChanged(
        insts,
        arch,
        from,
        until,
        reads,
        !call && slot ? slot : memory || call,
        call,
        effectIdx,
      );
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
    const arch = this.arch;
    const dstName = destination.name;
    const selfReads = variableReads(mapped).filter((read) =>
      arch.registerViews(dstName).has(read.name)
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
      inner = this.returnRegisterExprFromScan(
        readName,
        insts,
        idx,
        allowCallResult,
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
      exceedsInlineBudget(inner, selfReads.length) ||
      variableReads(inner).some((read) =>
        arch.registerViews(dstName).has(read.name)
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
    const callable = (this.ctx.options?.callables ??
        GlobalConfig.getBoolean("lift.callables") !== false)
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
    atSite = false,
  ): AssignmentNode | undefined {
    const select = selectOperands(inst, atSite);
    if (!select) return;
    const code = selectConditionCode(inst);
    const condition = inst.sourceCondition ??
      (code ? this.buildConditionFromRecentCmp(inst, code) : undefined);
    if (!condition) return;
    if (
      select.signed !== undefined && condition instanceof BinaryExpr &&
      !condition.integer && !inst.sourceCondition
    ) {
      condition.integer = integerSemantics(
        condition.left.integer?.bits ?? condition.left.typeInfo?.size ?? 64,
        select.signed,
      );
    }
    const arm = (value: IROperand): ExprNode => {
      const reg = value instanceof RegisterExpression ? value.register : value;
      if (reg instanceof IRRegister && !reg.entry && reg.readAt === undefined) {
        const previous = this.resolveRegisterValueBefore(reg.name, inst);
        if (previous) return previous;
      }
      return this.ctx.exprMapper.mapOperand(value);
    };
    return new AssignmentNode(
      range,
      new VarRefExpr(range, select.dst.name),
      new ConditionalExpr(
        range,
        condition,
        arm(select.whenTrue),
        arm(select.whenFalse),
      ),
    );
  }

  // TEST often precedes the MOV or LEA that loads a default value into
  // the tested register. Save the predicate before its input is lost.
  captureSelectTest(
    bb: IRBasicBlock,
    index: number,
    consumed: ReadonlySet<number>,
  ) {
    const ops = bb.instructions, test = ops[index];
    if (
      test.mnemonic !== "test" || test.opcode !== IROpcode.Cmp ||
      test.operands.length !== 2 ||
      test.unlifted?.length || test.sourceStatement !== undefined ||
      test.foldedInto !== undefined || consumed.has(test.addr) ||
      instructionHasStateBarrier(test)
    ) return;
    const cmp = selectComparison(test);
    if (
      cmp?.kind !== ComparisonKind.SignedZeroTest ||
      !(cmp.left instanceof IRRegister) ||
      ![8, 16, 32, 64].includes(cmp.left.size)
    ) return;
    let overwritten = false;
    for (let i = index + 1; i < ops.length; i++) {
      const inst = ops[i];
      if (
        inst.isCall() || inst.isJump() || inst.isReturn() ||
        inst.sourceStatement !== undefined || inst.unlifted?.length ||
        inst.foldedInto !== undefined || consumed.has(inst.addr) ||
        instructionHasStateBarrier(inst)
      ) return;
      if (inst.opcode === IROpcode.Cmov) {
        if (
          !overwritten || inst.setsFlags || inst.sourceCondition ||
          inst.branchPredicate ||
          inst.explicitPredicate || !selectOperands(inst, true) ||
          !/^cmov(?:e|z|ne|nz|g|l|ge|le|s|ns)$/.test(inst.mnemonic ?? "")
        ) return;
        const code = selectConditionCode(inst);
        if (!code || code !== inst.mnemonic?.slice(4)) return;
        const range: AddrRange = [test.addr, test.endAddr];
        const predicate = integerComparison(
          range,
          code,
          cmp.left,
          this.ctx.exprMapper.mapOperand(cmp.left),
          new ConstExpr(range, 0),
        );
        return predicate && this.savePredicate(test, inst, predicate);
      }
      if (!preservesConditionFlags(inst, this.arch)) return;
      if (this.writesRegisterView(inst, cmp.left.name)) overwritten = true;
    }
  }

  // Keep the flag test at its producer when a spill or address calculation
  // separates a comparison from its consumer in the same loop block.
  captureLoopTest(
    bb: IRBasicBlock,
    index: number,
    consumed: ReadonlySet<number>,
  ) {
    const ops = bb.instructions,
      cmp = ops[index],
      gap = ops[index + 1],
      use = ops[index + 2];
    const result = cmp.flagResult;
    if (
      cmp.opcode !== IROpcode.Cmp || !(result instanceof BinaryOpExpression) ||
      result.op !== "-" || result.floating || !use ||
      ![IROpcode.Cmov, IROpcode.CJmp].includes(use.opcode) ||
      use.sourceCondition || use.branchPredicate ||
      [cmp, gap, use].some((i) =>
        consumed.has(i.addr) || i.sourceStatement !== undefined ||
        i.unlifted?.length || instructionHasStateBarrier(i)
      ) ||
      gap.opcode !== IROpcode.Assign ||
      !preservesConditionFlags(gap, this.arch) ||
      !(use.expr instanceof ConditionalEffectExpression)
    ) return;
    const [lhs, rhs] = cmp.operands;
    if (
      !(rhs instanceof IRConstant) ||
      !(lhs instanceof IRRegister ||
        lhs instanceof IRMemoryRef && lhs.base &&
          this.arch.isStackBase(lhs.base.name))
    ) return;
    if (lhs instanceof IRMemoryRef) {
      if (
        !fixedStorage(lhs) || !(result.left instanceof MemoryExpression) ||
        !sameStorage(lhs, result.left.memref, this.arch)
      ) return;
    } else if (!this.writesRegisterView(gap, lhs.name)) return;
    const bits = lhs instanceof IRMemoryRef ? memoryBitWidth(lhs) : lhs.size;
    if (!bits || ![8, 16, 32, 64].includes(bits)) return;
    return this.savedZeroTest(cmp, use, result, bits);
  }

  // A store between a memory comparison and its branch can alias the
  // compared byte. Capture the flag before the store instead of reloading.
  captureMemoryBranch(
    bb: IRBasicBlock,
    index: number,
    consumed: ReadonlySet<number>,
  ) {
    const ops = bb.instructions, cmp = ops[index], use = ops.at(-1);
    const result = cmp.flagResult;
    if (
      cmp.mnemonic !== "cmp" || !(cmp.operands[0] instanceof IRMemoryRef) ||
      !(cmp.operands[1] instanceof IRConstant ||
        cmp.operands[1] instanceof IRRegister) ||
      !(result instanceof BinaryOpExpression) || result.op !== "-" ||
      result.floating ||
      !(result.left instanceof MemoryExpression) ||
      result.left.memref.hardwareRegister ||
      !(result.right instanceof ConstantExpression ||
        result.right instanceof RegisterExpression) ||
      use?.explicitPredicate ||
      use?.opcode !== IROpcode.CJmp || use.sourceCondition ||
      use.branchPredicate ||
      index >= ops.length - 2 || ops.length - index > 16
    ) return;
    const read = result.left.memref;
    const bits = memoryBitWidth(read);
    if (
      !bits || ![8, 16, 32, 64].includes(bits) ||
      ops.slice(index).some((i) =>
        consumed.has(i.addr) || i.sourceStatement !== undefined ||
        i.unlifted?.length || instructionHasStateBarrier(i)
      )
    ) return;
    const gap = ops.slice(index + 1, -1);
    if (
      !gap.some((i) => writesMemory(i, 0, read, this.arch)) ||
      gap.some((i) =>
        i.isCall() || i.isJump() || i.isReturn() ||
        !preservesConditionFlags(i, this.arch)
      )
    ) return;
    if (
      result.right instanceof RegisterExpression &&
      result.right.register.size !== bits
    ) return;
    const code = use.mnemonic ?? "";
    if (/^j(?:a|ae|b|be|g|ge|l|le|s|ns)$/.test(code)) {
      const predicate = integerComparison(
        [cmp.addr, cmp.endAddr],
        code,
        read,
        this.ctx.exprMapper.mapExpr(result.left),
        this.ctx.exprMapper.mapExpr(result.right),
      );
      return predicate && this.savePredicate(cmp, use, predicate);
    }
    return this.savedZeroTest(cmp, use, result, bits);
  }

  private savedZeroTest(
    cmp: IRInstruction,
    use: IRInstruction,
    result: BinaryOpExpression,
    bits: number,
  ) {
    if (!(use.expr instanceof ConditionalEffectExpression)) return;
    const c = use.expr.condition;
    const inverse = c instanceof UnaryOpExpression && c.op === "!";
    const flag = inverse ? c.operand : c;
    if (!(flag instanceof RegisterExpression) || flag.register.name !== "zf") {
      return;
    }
    const range: AddrRange = [cmp.addr, cmp.endAddr];
    const cast = (e: IRExpression) =>
      new CastExpr(
        range,
        TypeInfo.integer(bits, false),
        this.ctx.exprMapper.mapExpr(e),
      );
    const predicate = new BinaryExpr(
      range,
      inverse ? BinaryOperator.Ne : BinaryOperator.Eq,
      cast(result.left),
      cast(result.right),
    );
    return this.savePredicate(cmp, use, predicate);
  }

  private savePredicate(
    cmp: IRInstruction,
    use: IRInstruction,
    predicate: BinaryExpr,
  ) {
    const range: AddrRange = [cmp.addr, cmp.endAddr];
    const name = "predicate_" + cmp.addr.toString(16);
    const type = TypeInfo.boolean();
    use.sourceCondition = new BinaryExpr(
      range,
      BinaryOperator.Ne,
      new VarRefExpr(range, name, type),
      new ConstExpr(range, 0),
    );
    return new VariableDeclNode(range, name, type, predicate);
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
      this.arch,
    );
    const fact = recovery.branchFactAt(insts.length - 1);
    if (!fact) return;
    const { cmp, cmpIdx } = fact;
    const pair = selectComparison(cmp);
    if (!pair || pair.kind !== ComparisonKind.Integer) return;
    const inputs = [pair.left, pair.right];
    if (
      cmp.sourceStatement || cmp.unlifted?.length ||
      instructionHasStateBarrier(cmp) ||
      !inputs.every((op) =>
        op instanceof IRRegister || op instanceof IRConstant
      )
    ) return;
    const gap = insts.slice(cmpIdx + 1, -1);
    if (
      !gap.some((inst) =>
        inputs.some((op) =>
          op instanceof IRRegister && this.writesRegisterView(inst, op.name)
        )
      ) ||
      gap.some((inst) =>
        inst.unlifted?.length || instructionHasStateBarrier(inst) ||
        !preservesConditionFlags(inst, this.arch)
      )
    ) return;
    return fact;
  }

  private writesRegisterView(inst: IRInstruction, name: string): boolean {
    const overlaps = this.arch.registerViews(
      name,
    );
    return someRegisterWrite(inst, (written) => overlaps.has(written));
  }

  private isOriginalParameter(name: string, producer: IRInstruction): boolean {
    const index = this.registerWrites().position(producer);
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
      TypeInfo.integer(32, false),
      value,
    );
    narrow.registerTruncation = true;
    return narrow;
  }

  private conditionRecovery(consumer: IRInstruction) {
    return new ConditionRecovery(
      this.ctx.currentInsts,
      (op) => this.mapConditionOperand(consumer, op),
      this.arch,
      this.ctx.instructionBlocks,
    );
  }

  private buildConditionFromRecentCmp(
    inst: IRInstruction,
    code: string,
  ): BinaryExpr | undefined {
    const insts = this.ctx.currentInsts;
    const arch = this.arch;
    const idx = this.registerWrites().position(inst);
    if (idx < 0) return undefined;

    const local = localRegion(insts, idx, this.ctx.instructionBlocks);
    for (let i = idx - 1; i >= 0; i--) {
      const prev = insts[i];
      if (!local(prev)) break;
      if (prev.isCall()) return;
      if (isConditionalCompare(prev)) {
        return this.conditionRecovery(inst).conditionFromConsumer(inst, prev);
      }
      const stale = (value: ExprNode) =>
        this.readsRewrittenBefore(
          value,
          insts,
          i,
          instructionExprs(prev).length - 1,
          idx,
        );
      if (code === "vs" || code === "vc") {
        if (!prev.setsFlags && prev.opcode !== IROpcode.Cmp) {
          if (
            !preservesConditionFlags(prev, arch)
          ) return undefined;
          continue;
        }
        const condition = overflowCondition(
          [prev.addr, prev.endAddr],
          code,
          prev,
          (op) => {
            const value = operandLiteral(op);
            return value !== undefined
              ? new ConstExpr([prev.addr, prev.endAddr], value)
              : this.preSubtractionOperand(op, prev);
          },
          arch,
        );
        return condition && !stale(condition) ? condition : undefined;
      }
      // MI/PL test the sign bit of the wrapped result, not the signed
      // ordering of the operands (which also depends on overflow).
      const kind = conditionCodeFact(code)?.kind;
      const sign = kind === "sign";
      const result = (sign || kind === "zero") && flagResultRegister(prev);
      if (result) {
        const range: AddrRange = [prev.addr, inst.endAddr];
        const value = this.storedResult(result, range, true);
        // Once the result is gone, only a rebuilt difference can tell.
        if (!stale(value)) {
          const test = new BinaryExpr(
            range,
            conditionCodeToOperator(code)!,
            value,
            new ConstExpr(range, 0),
          );
          if (sign) test.integer = integerSemantics(result.size, true);
          return test;
        }
        if (selectComparison(prev, code)?.kind !== ComparisonKind.Subtract) {
          return;
        }
      }
      const cmp = selectComparison(prev, code);
      if (!cmp) {
        if (
          !preservesConditionFlags(prev, arch)
        ) return undefined;
        continue;
      }
      const mapper = this.ctx.exprMapper;
      const operand = (op: IROperand) =>
        cmp.kind === ComparisonKind.Subtract
          ? this.preSubtractionOperand(op, prev)
          : this.cmpOperandExpr(op, prev);
      const rightValue = cmp.kind === ComparisonKind.Floating
        ? undefined
        : operandLiteral(cmp.right);
      const [left, right] = mapper.atInstruction(prev, () => [
        operand(cmp.left),
        cmp.right instanceof IRConstant && cmp.right.enumHint
          ? mapper.mapExpr(new ConstantExpression(cmp.right))
          : rightValue !== undefined
          ? new ConstExpr([prev.addr, prev.endAddr], rightValue)
          : operand(cmp.right),
      ]);
      if (this.readsRewrittenBefore([left, right], insts, i, -1, idx)) return;
      if (cmp.kind === ComparisonKind.Floating) {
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
      if (
        cmp.kind === ComparisonKind.BitTest ||
        cmp.kind === ComparisonKind.SignedZeroTest
      ) {
        // TEST r,r clears OF and tests the sign and zero bits of r.
        // Therefore a signed cmovcc compares r against zero at its width.
        if (
          cmp.kind === ComparisonKind.SignedZeroTest &&
          cmp.left instanceof IRRegister &&
          /^(?:g|ge|l|le|s|ns)$/.test(code)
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
        const input = operandName(cmp.left);
        const parameter = functionParameterForRegister(
          this.ctx.currentFunctionParams,
          input,
          this.arch,
        );
        if (
          (rightValue === 1 || rightValue === 1n) &&
          left instanceof VarRefExpr && input &&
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
        const masked = new BinaryExpr(range, BinaryOperator.And, left, right);
        if (cmp.left instanceof IRRegister && cmp.left.size <= 64) {
          masked.integer = integerSemantics(cmp.left.size);
        }
        return new BinaryExpr(
          range,
          equal ? BinaryOperator.Eq : BinaryOperator.Ne,
          cmp.left instanceof IRRegister && cmp.right instanceof IRRegister &&
            sameRegisterRead(cmp.left, cmp.right)
            ? left
            : masked,
          new ConstExpr(range, 0),
        );
      }
      return integerComparison(
        [prev.addr, prev.endAddr],
        code,
        cmp.left,
        left,
        right,
      );
    }
    return undefined;
  }

  private preSubtractionOperand(
    op: IROperand,
    producer: IRInstruction,
  ): ExprNode {
    const src = op instanceof IRRegister &&
      flagInput(
        this.ctx.currentInsts,
        this.registerWrites().position(producer),
        op,
        this.ctx.instructionBlocks,
        this.arch,
      );
    return src
      ? this.ctx.exprMapper.mapExpr(src)
      : this.cmpOperandExpr(op, producer);
  }

  private cmpOperandExpr(op: IROperand, producer?: IRInstruction): ExprNode {
    const name = operandName(op);
    // Only surface parameter names backed by function facts (afvj/afij).
    const parameter = functionParameterForRegister(
      this.ctx.currentFunctionParams,
      name,
      this.arch,
    );
    if (
      parameter &&
      (!producer || (name && this.isOriginalParameter(name, producer)))
    ) {
      const value = new VarRefExpr([0, 0], parameter.name, parameter.type);
      if (op instanceof IRRegister && op.size > 0 && op.size <= 128) {
        value.integer = integerSemantics(op.size);
      }
      return value;
    }
    return this.ctx.exprMapper.mapOperand(op);
  }

  /** Only exact integers can index the syscall table or a selector vector. */
  private literalNumber(expr?: ExprNode): number | undefined {
    if (!(expr instanceof ConstExpr) || typeof expr.value === "string") return;
    // A mapped typed literal such as 41.0 still needs integer semantics.
    if (expr.typeInfo && !expr.integer) return;
    const n = Number(expr.value);
    return Number.isSafeInteger(n) ? n : undefined;
  }

  /** Whether the instruction is an inline syscall/software interrupt. */
  private isSyscallInstruction(inst: IRInstruction): boolean {
    return (this.ctx.options?.syscalls ??
      GlobalConfig.getBoolean("syscalls") !== false) &&
      isInlineSyscall(inst, this.arch);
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
    const number = this.literalNumber(numberExpr);
    const info = number !== undefined
      ? r2?.getSyscallInfo?.(number)
      : undefined;
    const argRegisters: string[] = r2?.getSyscallArgRegisters?.() ?? [];

    // Keep every ABI slot for an unknown number; unresolved named arguments
    // must also retain their position rather than shifting later arguments.
    const convention = r2?.getSyscallConvention?.();
    const argCount = info ? info.argCount : argRegisters.length;
    let args: ExprNode[] = [];
    let firstArgument: number | undefined;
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
      if (index === 0) firstArgument = this.literalNumber(resolved);
      args.push(
        resolved ??
          (register
            ? this.liveRegister(range, register)
            : new VarRefExpr(range, `syscall_arg${index + 1}`)),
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
          : this.liveRegister(range, numberRegister),
      );
    }
    const operation = syscallArgumentVector(
      info,
      convention,
      argRegisters,
      firstArgument,
      this.arch.stackSlotSize(),
    );
    const expanded = operation && this.vectorArguments(inst, operation.layout);
    if (expanded && operation) {
      name = operation.name;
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
      multiplexer: expanded ? operation?.multiplexer : undefined,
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

  private vectorArguments(
    inst: IRInstruction,
    layout: StackArgumentLayout,
  ): ExprNode[] | undefined {
    const block = this.ctx.instructionBlocks?.get(inst.addr);
    const end = this.registerWrites().position(inst);
    if (block === undefined || end < 0) return;
    let start = end;
    while (
      start > 0 && end - start < STACK_ARGUMENT_SCAN_LIMIT &&
      this.ctx.instructionBlocks?.get(this.ctx.currentInsts[start - 1].addr) ===
        block
    ) start--;
    const values = recoverStackArguments(
      this.ctx.currentInsts.slice(start, end),
      layout,
      this.arch,
    );
    return values?.map((value) => {
      if (value instanceof RegisterExpression) {
        return this.syscallRegisterValue(value.register.name, inst) ??
          this.liveRegister([inst.addr, inst.endAddr], value.register.name);
      }
      return this.ctx.exprMapper.mapExpr(value);
    });
  }

  private resolveRegisterValueBefore(
    regName: string,
    before: IRInstruction,
  ): ExprNode | undefined {
    const idx = this.registerWrites().position(before);
    if (idx < 0) return undefined;

    const arch = this.arch;
    const insts = this.ctx.currentInsts;
    const write = this.registerWrites().read(regName, idx);
    if (!write) return;
    const i = write.idx;
    const prev = insts[i];
    let value: ExprNode | undefined;
    if (!write.src) {
      const select = this.mapConditionalMove(prev, [prev.addr, prev.endAddr]);
      if (!(select?.value instanceof ConditionalExpr)) return;
      value = select.value;
    } else {
      const first = insts[i - 1];
      const block = this.ctx.instructionBlocks?.get(prev.addr);
      if (
        first && block !== undefined &&
        this.ctx.instructionBlocks?.get(first.addr) === block
      ) {
        const transfer = stackLiteral(first, prev, arch);
        if (transfer && transfer.result === write.dst) {
          const bits = BigInt.asUintN(transfer.bits, transfer.value);
          return new ConstExpr(
            [first.addr, prev.endAddr],
            bits <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bits) : bits,
          );
        }
      }
      value = this.mapLeaSource(prev) ?? this.ctx.exprMapper.mapExpr(
        foldIntegerExpression(write.src, arch) ?? write.src,
      );
    }
    return value && !this.readsRewrittenBefore(value, insts, i, -1, idx)
      ? value
      : undefined;
  }

  /** Preserve the machine width without inferring a source-level prototype. */
  private liveRegister(range: AddrRange, name: string): VarRefExpr {
    const read = new VarRefExpr(range, name);
    const width = this.arch.registerBitWidth(name);
    if (Number.isInteger(width) && width > 0 && width <= 128) {
      read.integer = integerSemantics(width);
    }
    return read;
  }

  private syscallRegisterValue(
    reg: string,
    inst: IRInstruction,
    numericOnly = false,
  ): ExprNode | undefined {
    const snapshot = snapshotBefore(this.ctx.argSnapshots, inst);
    if (!snapshot) return this.resolveRegisterValueBefore(reg, inst);
    const arch = this.arch;
    const key = arch.canonicalRegister(reg) ?? reg;
    const value = snapshot.regs.get(key);
    if (!value) return undefined;
    const constant = foldIntegerExpression(value, arch);
    if (constant) {
      return numericOnly
        ? new ConstExpr([inst.addr, inst.endAddr], constant.constant.value)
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
        !arch.isRegister(mapped.name)
      ? mapped
      : undefined;
  }

  private stringReferencedBy(inst: IRInstruction): string | undefined {
    const direct = this.stringAt(inst.ptr);
    if (direct !== undefined) return direct;

    const refs = inst.refs;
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
    const resolved = this.ctx.r2?.getStringAt?.(addr);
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
      if (this.arch.isProgramCounter(dname)) {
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

    // A select followed by a second write can still use the recovered
    // comparison here. Keep the remaining effects at this instruction.
    if (
      assign && inst.opcode === IROpcode.Cmov &&
      srcExpr instanceof ConditionalExpression && inst.exprs?.[0] === assign
    ) {
      const select = this.mapConditionalMove(inst, range, true);
      if (select) return select;
    }

    // Regular assignment
    const dst = this.ctx.exprMapper.mapAssignmentTarget(dstExpr);
    const src = this.mapLeaSource(inst) ?? this.ctx.exprMapper.mapExpr(srcExpr);
    if (
      inst.lockedRmw && dstExpr instanceof MemoryExpression &&
      srcExpr instanceof BinaryOpExpression &&
      srcExpr.left instanceof MemoryExpression &&
      sameMemoryAddress(dstExpr.memref, srcExpr.left.memref) &&
      memoryBitWidth(dstExpr.memref) === memoryBitWidth(srcExpr.left.memref) &&
      src instanceof BinaryExpr &&
      !src.floating &&
      src.op ===
        ({ add: "+", sub: "-", and: "&", or: "|", xor: "^" })[inst.lockedRmw] &&
      dst.typeInfo?.size === Number(inst.opex?.operands?.[0]?.size) * 8
    ) {
      const rmw = new CallExpr(range, "__atomic_fetch_" + inst.lockedRmw, [
        new UnaryExpr(range, UnaryOperator.AddressOf, dst),
        src.right,
        new VarRefExpr(range, "__ATOMIC_SEQ_CST"),
      ], dst.typeInfo);
      rmw.callKind = "atomic";
      rmw.machineClobbers = ["cf", "of", "sf", "zf", "pf", "af"];
      return new ExprStmtNode(range, rmw);
    }
    return new AssignmentNode(range, dst, src);
  }

  /** Map LEA as an address computation instead of a memory load. */
  mapLeaSource(inst: IRInstruction): ExprNode | undefined {
    // A decoder can also classify a page immediate as LEA. Only a
    // memory operand needs the special address-versus-load treatment.
    const memory = addressOperand(inst);
    if (!memory) return;
    const str = this.stringReferencedBy(inst);
    if (str !== undefined) {
      return new ConstExpr([inst.addr, inst.endAddr], str);
    }

    // `lea rdx, [rip + X]` names the absolute address end + X; keep the
    // flag/table name that address carries instead of `rip + X`.
    if (
      memory.base && !memory.index &&
      this.arch.isProgramCounter(memory.base.name) &&
      typeof memory.offset === "number"
    ) {
      return this.ctx.exprMapper.mapExpr(
        new ConstantExpression(
          new IRConstant(inst.endAddr + memory.offset, memory.address.bits),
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
    const idx = this.registerWrites().position(inst);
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
    const index = this.registerWrites().position(branch);
    if (index < 0) return undefined;
    const recovery = this.conditionRecovery(branch);
    const current = this.ctx.basicBlocks?.get(branch.addr);
    const cmp = current &&
      predecessorCompare(current, branch, this.ctx.functionEntry);
    if (cmp) {
      const inherited = recovery.conditionFromConsumer(branch, cmp);
      if (inherited) return inherited;
    }
    const fact = recovery.branchFactAt(index);
    if (fact) {
      const code = recovery.conditionCode(branch);
      const armResult = fact.cmpIdx < index &&
        conditionCodeFact(code ?? "")?.kind === "zero" &&
        flagResultRegister(fact.cmp);
      // Conditional chains validate each input at its producer.
      if (isConditionalCompare(fact.cmp)) return fact.condition;
      // Carry after ADDS is expressed in terms of the already-written
      // sum. Replaying the producer would count its own write as a kill.
      if (
        fact.cmp.mnemonic === "adds" && fact.cmp.endAddr === branch.addr &&
        /^(lo|cc|hs|cs)$/.test(code ?? "") && fact.cmpIdx + 1 === index &&
        !fact.cmp.unlifted?.length && !instructionHasStateBarrier(fact.cmp) &&
        this.ctx.instructionBlocks?.get(fact.cmp.addr) ===
          this.ctx.instructionBlocks?.get(branch.addr)
      ) return fact.condition;
      const producerStart = fact.cmpIdx;
      const between = insts.slice(producerStart + 1, index);
      const blocks = this.ctx.instructionBlocks;
      const block = blocks?.get(branch.addr);
      // The masked or decremented result supplies Z for Eq/Ne. Read its stored result
      // instead of replaying pre-operation inputs (which may already have
      // changed or have been loaded from memory).
      const arch = this.arch;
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
            (fact.cmp.endAddr === branch.addr &&
              finalAfterCaptures(fact.cmp) &&
              fact.cmp.expr.src.left instanceof RegisterExpression &&
              fact.cmp.expr.src.left.register.size ===
                fact.cmp.expr.dst.register.size &&
              fact.cmp.expr.src.op === BinaryOperator.Sub &&
              fact.cmp.expr.src.left.register.name ===
                fact.cmp.expr.dst.register.name)) &&
          [BinaryOperator.Eq, BinaryOperator.Ne].includes(fact.condition.op) &&
          fact.condition.right instanceof ConstExpr &&
          fact.condition.right.value === 0;
      let condition: ExprNode = fact.condition;
      let producerEffect = -1;
      // Compare the actual byte ranges. In particular two RIP-relative
      // operands use different instruction ends as their address bases.
      const [input, limit] = fact.cmp.mnemonic === "cmp"
        ? flagComparison(fact.cmp) ?? []
        : [];
      const memory = input && memoryReference(input);
      const slot = memory && limit instanceof IRConstant &&
          !memory.index && !memory.hardwareRegister &&
          memory.addressMask === undefined &&
          (!memory.base || !arch.isProgramCounter(memory.base.name))
        ? memory
        : undefined;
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
      if (
        !instructionHasStateBarrier(insts[producerStart]) &&
        !insts[producerStart].unlifted?.length &&
        !between.some((inst) => (
          instructionHasStateBarrier(inst) || inst.unlifted?.length ||
          inst.isCall() || inst.isJump() || inst.isReturn() ||
          !preservesConditionFlags(inst, arch)
        )) &&
        (fact.cmpIdx === index || storedZeroTest ||
          selectComparison(fact.cmp) !== undefined ||
          /^v[sc]$/.test(recovery.conditionCode(branch) ?? "")) &&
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
          slot,
        )
      ) {
        return condition;
      }
    }
    return branch.expr instanceof ConditionalEffectExpression
      ? this.ctx.exprMapper.mapExpr(branch.expr.condition)
      : undefined;
  }

  mapConditionOperand(branch: IRInstruction, op: IROperand): ExprNode {
    const regName = operandName(op);
    if (!regName || !this.arch.isRegister(regName)) {
      return this.ctx.exprMapper.mapOperand(op);
    }

    const idx = this.registerWrites().position(branch);
    if (idx < 0) return this.ctx.exprMapper.mapOperand(op);

    const arch = this.arch;
    const i = this.registerWrites().call(regName, idx);
    if (i < 0) return this.ctx.exprMapper.mapOperand(op);
    const prev = this.ctx.currentInsts[i];
    const call = this.mapCallExpr(prev, [prev.addr, prev.endAddr]);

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
    ) return this.ctx.exprMapper.mapOperand(op);
    return call;
  }

  private functionNameFromOperand(inst: IRInstruction): string | undefined {
    const resolved = inst.callTarget;
    if (typeof resolved === "string" && resolved) return resolved;
    const displayOperands = inst.displayOperands;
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
    const value = operandLiteral(inst.operands?.[0]);
    if (value !== undefined) return Number(value);

    const match = fnName.match(/^(?:fcn|sub)\.0*([0-9a-f]+)$/i);
    if (match) return parseInt(match[1], 16);
    return undefined;
  }

  private tryMapPseudoCall(
    inst: IRInstruction,
    srcExpr: IRExpression,
    range: AddrRange,
  ): ExprStmtNode | undefined {
    // Tail calls have already been handled. An indirect branch is still
    // a branch, regardless of the register name or displayed mnemonic.
    if (inst.isJump()) return;
    if (
      !inst.isCall() &&
      !(srcExpr instanceof RegisterExpression ||
        srcExpr instanceof MemoryExpression)
    ) return;

    let targetAddr: number | undefined;
    if (srcExpr instanceof ConstantExpression) {
      targetAddr = Number(srcExpr.constant.value);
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
      const displayOperands = inst.displayOperands;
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

  private annotateCallWithType(
    callNode: CallExpr,
    fnName: string,
    args: ExprNode[],
  ): void {
    try {
      const coreFoundation = coreFoundationCallInfo(fnName);
      if (coreFoundation) {
        const pointerBits = this.arch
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
        const pointerBits = this.arch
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
        callNode.javaType = java.returnType;
        const { args } = logicalArgs(callNode, java);
        java.parameterTypes.forEach((name, index) => {
          const type = this.parseCType(name);
          if (type && args[index]) args[index].typeInfo = type;
        });
        return;
      }

      const csharp = parseCSharpMethodSignature(fnName);
      if (csharp) {
        const isAllocation = String(callNode.callKind || "").toLowerCase() ===
          "newobj";
        const sourceType = isAllocation ? csharp.owner : csharp.returnType;
        const retType = this.parseCType(sourceType);
        if (retType) this.setCallReturnType(callNode, retType);
        callNode.csharpType = sourceType;
        const offset = managedReceiverSlots(csharp, callNode.callKind);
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

      const ftype: AnalyzedSignature | null | undefined =
        callNode.functionSummary?.allocationWrapper
          ? allocationSignature
          : this.ctx.r2?.getFunctionType?.(fnName);
      const tail = callNode.functionSummary?.tailPointerReturn;
      const declared = ftype?.ret ?? ftype?.returnType ?? ftype?.return;
      const retType = this.parseCType(
        tail && ftype?.reflowInferredSignature ? tail : declared ?? tail,
      );
      if (retType) this.setCallReturnType(callNode, retType);
      if (!ftype || typeof ftype !== "object") return;
      const isObjCMessage = isObjectiveCMessageSend(fnName);

      if (ftype.name) callNode.func = ftype.name;
      if (ftype.reflowInferredSignature) return;

      if (Array.isArray(ftype.args) && args?.length > 0) {
        for (let k = 0; k < Math.min(args.length, ftype.args.length); k++) {
          if (isVariadicParameter(ftype.args[k])) break;
          const type = ftype.args[k].type;
          if (typeof type !== "string") continue;
          const at = this.parseCType(type);
          const aexpr = args[k];
          if (aexpr?.kind === AstKind.VarRef || aexpr?.kind === AstKind.Const) {
            aexpr.typeInfo = at;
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
          !isObjCMessage && !variadic &&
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
    const pointerBits = this.arch.stackSlotSize() *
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
    call.returnStorage = this.arch
      .returnStorageForType(type);
  }
}
