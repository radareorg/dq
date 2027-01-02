import type { TypeInfo } from "../ir/IR.ts";
import {
  dalvikArguments,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import { mayAlias, sameMemoryAddress, sameStorage } from "../ir/Storage.ts";
import {
  inputsChanged,
  localRegion,
  overwritesInputs,
  readsStaleValue,
  registerDefinitionBefore,
  registerWriteIndex,
} from "./RegisterInputs.ts";
import { recoverSolanaRustCall } from "../semantics/Solana.ts";
// src/analysis/CallSiteAnalyzer.ts
// Recovers typed callsite facts before high-level AST instruction mapping.

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRExpression,
  type IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  memoryBitWidth,
  MemoryExpression,
  memoryReference,
  RegisterExpression,
  someRegisterRead,
  someRegisterWrite,
  storeFromOperands,
  storeReference,
} from "../ir/IR.ts";
import { arcOperandRegister } from "../semantics/RuntimeSymbol.ts";
import { recoverSwiftCallable } from "../semantics/SwiftCallable.ts";
import { recoverRustPrint } from "../semantics/RustFormatting.ts";
import { recoverNativeCallable } from "../semantics/CallableNative.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { checkedCallResult } from "../semantics/CheckedCallResult.ts";
import { countedStackVarargs } from "../semantics/CountedVarargs.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import {
  type Snapshot,
  snapshotBefore,
  snapshotWords,
} from "../passes/DefinitionState.ts";
import type { CallableRecoveryContext } from "./CallableRecovery.ts";
import {
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  machineReads,
  someAst,
} from "../ast/AstTraversal.ts";
import {
  type CallSiteConfidence,
  type CallSiteFact,
  type CallSiteProvenance,
} from "../structurer/CallSiteFact.ts";
import {
  type ArgumentScan,
  CallArgRecovery,
} from "../structurer/CallArgRecovery.ts";
import { recoverSelect } from "../structurer/ControlFlowSynthesizer.ts";
import { ExprMapper } from "../structurer/ExprMapper.ts";
import {
  hasDynamicStackStore,
  OutgoingStackSlots,
  stackSlotFromMemoryRef,
  StackSlotNameMap,
  stackStoreSlotFromInstruction,
} from "../structurer/StackSlot.ts";
import { Logger } from "../utils/Logger.ts";
import {
  decodeObjectiveCMessage,
  isObjectiveCMessageSend,
  objectiveCFloatSetterArgument,
  objectiveCMessageProbeArgumentCount,
  objectiveCMessageSendInfo,
} from "../semantics/ObjectiveCMessage.ts";
import type { CPlusPlusClassFact } from "../semantics/CPlusPlusTypes.ts";
import type {
  Radare2Interface,
  RegisterVarargs,
} from "../r2/RadareInterface.ts";
import {
  coreFoundationArgumentConstantName,
  coreFoundationCallInfo,
} from "../semantics/CoreFoundation.ts";
import {
  jniArgumentConstantName,
  jniDispatchCallInfo,
} from "../semantics/JNI.ts";
import { JNICallResolver } from "./JNICallResolver.ts";
import {
  type FormatArgument,
  formatArguments,
  formatCall,
  FormatSlot,
} from "../semantics/Printf.ts";
import {
  functionParameterForRegister,
  type LocatedFunctionParameter,
} from "./FunctionParameterStorage.ts";
import { visitEntryReads } from "./EntryRegisters.ts";
import { armFormatPair } from "./ArmFormatPair.ts";

export interface CallSiteAnalyzerContext {
  ir?: IRFunction;
  sourceLanguage?: string;
  callables?: boolean;
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  localVarMap: StackSlotNameMap;
  exprMapper: ExprMapper;
  callArgRecovery: CallArgRecovery;
  argSnapshots?: Map<number, CallSiteSnapshot>;
  currentFunctionName?: string;
  currentFunctionParams?: Array<LocatedFunctionParameter<TypeInfo>>;
  /** Basic-block identity for each flattened instruction address. */
  instructionBlocks?: ReadonlyMap<number, number>;
  basicBlocks?: ReadonlyMap<number, IRBasicBlock>;
  /** Instruction addrs already materialized elsewhere (e.g. ternary decls). */
  consumedInstAddrs?: ReadonlySet<number>;
}

export type CallSiteSnapshot = Snapshot;

interface VarargSpill {
  arg: ExprNode;
  consumedAddr?: number;
}

interface RecoveredArgs {
  args: ExprNode[];
  argumentStorage?: readonly string[];
  confidence: CallSiteConfidence;
  provenance: CallSiteProvenance[];
  consumedAddrs?: number[];
}

export class CallSiteAnalyzer {
  private get arch() {
    return this.ctx.callArgRecovery.archModel();
  }

  private log = new Logger("CallSiteAnalyzer");
  private entryReads?: ReturnType<typeof visitEntryReads>;
  private writes?: ReturnType<typeof registerWriteIndex>;
  private indirectTargetProbes = new Set<IRInstruction>();
  private facts?: Map<number, CallSiteFact>;

  constructor(private ctx: CallSiteAnalyzerContext) {}

  private createIndex() {
    return registerWriteIndex(this.ctx.currentInsts, this.arch, {
      blocks: this.ctx.instructionBlocks,
    });
  }

  analyze(): Map<number, CallSiteFact> {
    // Each run owns its result. An instruction may be skipped on a later pass.
    this.ctx.exprMapper.updateContext({ currentInstruction: undefined });
    this.entryReads = undefined;
    const writes = this.writes = this.createIndex();
    this.indirectTargetProbes.clear();
    this.facts = new Map<number, CallSiteFact>();

    for (const [index, inst] of this.ctx.currentInsts.entries()) {
      if (inst.sourceStatement) continue;
      const virtualTail = this.virtualTailCall(inst);
      if (!virtualTail && !this.isCallSiteCandidate(inst)) continue;

      const target = this.callTargetName(inst) || "<unknown>";
      const arc = arcOperandRegister(target);
      const recovered: RecoveredArgs = virtualTail ?? (arc
        ? {
          args: [new VarRefExpr([inst.addr, inst.endAddr], arc)],
          confidence: "high",
          provenance: ["signature"],
        }
        : this.recoverCallArgs(inst, index));
      if (
        !inst.objcDispatch?.signature && recovered.args.length === 2 &&
        target.includes("objc_msgSend")
      ) {
        const selector = objectiveCMessageSendInfo(target)?.embeddedSelector;
        const block = this.ctx.instructionBlocks?.get(inst.addr);
        const instructions = block === undefined
          ? undefined
          : this.ctx.basicBlocks?.get(block)?.instructions;
        const scalar = selector && instructions &&
          objectiveCFloatSetterArgument(selector, instructions, inst);
        if (scalar) recovered.args.splice(1, 0, scalar);
      }
      // Probing can find a call result in a later ABI slot while an earlier
      // slot is missing. buildArgList drops that gap: the producing call is
      // consumed only if it survives in the arguments actually emitted.
      recovered.consumedAddrs = recovered.consumedAddrs?.filter((addr) => {
        const producer = this.ctx.currentInsts[writes.position(addr)];
        return !producer?.isCall() ||
          recovered.args.some((arg) =>
            someAst(
              arg,
              (node) =>
                node instanceof CallExpr && node.addrRange[0] === addr &&
                node.addrRange[1] === producer.endAddr,
            )
          );
      });
      const fact: CallSiteFact = {
        functionSummary: inst.callSummary,
        addr: inst.addr,
        target,
        targetAddr: Number.isFinite(inst.callTargetAddr)
          ? inst.callTargetAddr
          : undefined,
        args: recovered.args,
        confidence: recovered.confidence,
        provenance: recovered.provenance,
        consumedAddrs: recovered.consumedAddrs,
        returnStorage: arc ? undefined : inst.callStorage?.returnRegister,
      };
      if (
        this.ctx.callables ??
          GlobalConfig.getBoolean("lift.callables") !== false
      ) {
        const callableContext: CallableRecoveryContext = {
          ...this.ctx,
          arch: this.arch,
          fact,
          machineArgs: fact.args,
          mapExpr: (expression, at) =>
            this.ctx.exprMapper.atInstruction(
              at,
              () => this.ctx.exprMapper.mapExpr(expression),
            ),
          mapOperand: (operand, at) =>
            this.ctx.exprMapper.atInstruction(
              at,
              () => this.ctx.exprMapper.mapOperand(operand),
            ),
        };
        fact.callable = recoverSwiftCallable(callableContext, inst, index) ??
          recoverNativeCallable(callableContext, inst, index);
      }
      fact.returnValue = inst.sourceCall ?? new CallExpr(
        [inst.addr, inst.endAddr],
        fact.target,
        [...fact.args],
      );
      fact.returnValue.func = fact.target;
      fact.returnValue.args = [...fact.args];
      fact.returnValue.targetAddr = fact.targetAddr;
      fact.returnValue.functionSummary = fact.functionSummary;
      if (inst.objcDispatch) {
        fact.returnValue.unresolvedObjectiveC = inst.objcDispatch.unresolved;
        if (inst.objcDispatch.signature) {
          fact.returnValue.typeInfo = inst.objcDispatch.signature.result;
        }
        if (
          inst.objcDispatch.superSetup &&
          /^(?:swift|objc)$/.test(this.ctx.sourceLanguage ?? "") &&
          decodeObjectiveCMessage(fact.returnValue)?.complete
        ) {
          // The source receiver is self. Keeping &objc_super here would
          // leave a fictitious read of the restored stack pointer.
          fact.args[0] =
            fact.returnValue.args[0] =
              new VarRefExpr([inst.addr, inst.endAddr], "self");
          fact.consumedAddrs = [
            ...(fact.consumedAddrs ?? []),
            ...inst.objcDispatch.superSetup,
          ];
        }
      } else if (objectiveCMessageSendInfo(target)?.isSuper) {
        fact.returnValue.unresolvedObjectiveC = true;
      }
      fact.returnValue.doesNotReturn = !!fact.functionSummary?.doesNotReturn &&
        !inst.conditionalCall;
      fact.returnValue.argumentStorage = arc
        ? [arc]
        : recovered.argumentStorage ?? inst.callStorage?.argumentRegisters;
      if (inst.sampledCallee) {
        // This is the actual sampled machine value, not an optional source
        // callable simplification. Display operands may name overwritten
        // registers and must never replace it after a delay slot.
        const callee = inst.sampledCallee;
        fact.returnValue.callee = this.ctx.exprMapper.atInstruction(
          inst,
          () => this.ctx.exprMapper.mapExpr(callee),
        );
      }
      if (fact.returnStorage) {
        fact.returnValue.returnStorage = fact.returnStorage;
      }
      if (this.ctx.sourceLanguage === "rust") {
        const recovered = recoverRustPrint(this.ctx, inst, fact.target) ??
          recoverSolanaRustCall(this.ctx, inst, fact.target, fact.args);
        if (recovered) {
          fact.rustCall = recovered;
        }
      }
      const virtualCall = virtualTail?.dispatch ??
        this.recoverCPlusPlusVirtualCall(inst, fact.args);
      if (virtualCall) {
        fact.returnValue.args = [...fact.args];
        fact.returnValue.receiver = virtualCall.receiver;
        fact.returnValue.cPlusPlusVirtualCall = virtualCall.fact;
        if (virtualCall.slotAddr !== undefined && !virtualTail) {
          (fact.consumedAddrs ??= []).push(virtualCall.slotAddr);
        }
      } else if (
        !fact.callable && !fact.returnValue.callee &&
        /^(?:c|cpp|c\+\+|cxx)$/i.test(this.ctx.sourceLanguage ?? "") &&
        (inst.mnemonic === "blr" || inst.mnemonic === "br" ||
          inst.mnemonic === "blx" && this.arch.arm.literalPool) &&
        inst.operands[0] instanceof IRRegister &&
        inst.operands[0].name === target
      ) {
        // A register dispatch is a read. Track it through substitutions
        // and liveness just like an argument, even without source types.
        fact.returnValue.callee = new VarRefExpr(
          [inst.addr, inst.endAddr],
          target,
        );
        fact.returnValue.untypedCallee = true;
      }
      this.facts.set(inst.addr, fact);
    }

    this.writes = undefined;
    return this.facts;
  }

  /** A frameless ARM64 wrapper can end in two vtable loads and a BR. */
  private virtualTailCall(inst: IRInstruction) {
    const instructions = this.ctx.currentInsts;
    if (
      inst.opcode !== IROpcode.Jmp || inst.mnemonic !== "br" ||
      inst.jump !== undefined || inst.tailCall ||
      !/^(?:cpp|c\+\+|cxx)$/i.test(this.ctx.sourceLanguage ?? "") ||
      instructions.length !== 3 || inst !== instructions[2] ||
      this.ctx.basicBlocks?.size !== 1
    ) return;
    const block = this.ctx.basicBlocks.values().next().value;
    if (!block || block.switchOp || block.successors.size) return;
    const loads = instructions.slice(0, 2);
    if (
      loads.some((op) =>
        op.mnemonic !== "ldr" || instructionExprs(op).length !== 1 ||
        !(op.operands[0] instanceof IRRegister) ||
        !/^x\d+$/.test(op.operands[0].name)
      )
    ) return;
    const args: ExprNode[] = [];
    const dispatch = this.recoverCPlusPlusVirtualCall(inst, args);
    if (
      !dispatch?.fact.owner || !(dispatch.receiver instanceof VarRefExpr) ||
      dispatch.receiver.name !== this.ctx.currentFunctionParams?.[0]?.name ||
      args.length !== dispatch.arity + 1 ||
      args.length !== this.ctx.currentFunctionParams?.length
    ) return;
    inst.tailCall = true;
    inst.forwardsEntryArguments = true;
    return {
      dispatch,
      args,
      confidence: "high" as const,
      provenance: ["signature" as const],
      consumedAddrs: loads.map((load) => load.addr),
    };
  }

  /** Recognize `fn = (*receiver)[slot]; fn(receiver, ...)` dispatch. */
  private recoverCPlusPlusVirtualCall(
    call: IRInstruction,
    args: ExprNode[],
  ):
    | {
      receiver: ExprNode;
      arity: number;
      slotAddr?: number;
      fact: { owner?: string; method: string; vtableOffset: number };
    }
    | undefined {
    const target = this.callTargetName(call);
    const arch = this.arch;
    if (!target || !arch.isRegister(target)) return undefined;
    const callIndex = this.writes?.position(call) ??
      this.ctx.currentInsts.indexOf(call);
    if (callIndex < 0) return undefined;

    const slotLoad = this.previousRegisterDefinition(target, callIndex);
    if (!slotLoad) return undefined;
    const slotMemory = slotLoad?.src instanceof MemoryExpression
      ? slotLoad.src.memref
      : undefined;
    const vtableRegister = slotMemory?.base?.name;
    if (
      !slotMemory || slotMemory.index || !vtableRegister ||
      slotMemory.offset < 0
    ) {
      return undefined;
    }
    let offset = slotMemory.offset;
    let vptrLoad = this.previousRegisterDefinition(
      vtableRegister,
      slotLoad.idx,
    );
    // GCC can advance the vptr to the selected slot with a separate add.
    const add = vptrLoad?.src;
    if (
      vptrLoad && add instanceof BinaryOpExpression && add.op === "+" &&
      add.left instanceof RegisterExpression &&
      add.left.register.name === vtableRegister &&
      add.right instanceof ConstantExpression
    ) {
      const delta = this.safeAddress(add.right.constant.value);
      if (delta === undefined) return;
      offset += delta;
      vptrLoad = this.previousRegisterDefinition(
        vtableRegister,
        vptrLoad.idx,
      );
    }
    const vptrMemory = vptrLoad?.src instanceof MemoryExpression
      ? vptrLoad.src.memref
      : undefined;
    let receiverRegister = vptrMemory?.base?.name;
    if (
      !vptrLoad || !vptrMemory || vptrMemory.index || !receiverRegister ||
      vptrMemory.offset < 0
    ) {
      return undefined;
    }

    // Trace an unoptimized receiver reload back to the spilled parameter.
    const reload = this.previousRegisterDefinition(
      receiverRegister,
      vptrLoad.idx,
    );
    if (reload === null) return;
    let receiverStore: number | undefined;
    if (reload && reload.src instanceof MemoryExpression) {
      const mem = reload.src.memref;
      const slot = stackSlotFromMemoryRef(mem, arch);
      const store = slot && this.previousStackStore(mem, reload.idx);
      if (
        !store || !(store.src instanceof RegisterExpression) ||
        this.previousRegisterDefinition(store.src.register.name, store.idx) !==
          undefined
      ) return;
      receiverRegister = store.src.register.name;
      receiverStore = store.idx;
    }
    const parameter = functionParameterForRegister(
      this.ctx.currentFunctionParams,
      receiverRegister,
      arch,
    );
    if (reload) {
      const arg = args[0];
      if (!parameter || !(arg instanceof VarRefExpr)) return;
      if (arg.name !== parameter.name) {
        // GCC reloads the receiver separately for the vptr and the call.
        if (receiverStore === undefined || !arch.isRegister(arg.name)) return;
        const actual = this.previousRegisterDefinition(arg.name, callIndex);
        if (
          !(actual?.src instanceof MemoryExpression) ||
          this.previousStackStore(actual.src.memref, actual.idx)?.idx !==
            receiverStore
        ) return;
      }
    }
    const parameterType = parameter?.type?.name ?? "";
    const owner = parameterType
      .replace(/\b(?:const|volatile|class|struct)\b/g, "")
      .replace(/[&*]/g, "")
      .trim();
    const classes = this.ctx.r2?.getClassFacts?.() || [];
    let candidates = classes
      .filter((cls) => !owner || cls.name === owner)
      .flatMap((cls) => cls.methods)
      .filter((method) =>
        method.vtableOffset === offset &&
        (method.vtableBaseOffset ?? 0) === vptrMemory.offset
      );
    if (owner && candidates.length === 0) {
      // The load is relative to the interface pointer. Each implementation's
      // vtable offset is relative to its complete object instead.
      const byName = new Map(classes.map((cls) => [cls.name, cls]));
      candidates = classes.flatMap((cls) =>
        cls.methods.filter((method) =>
          method.vtableOffset === offset && this.hasBaseAt(
            cls.name,
            owner,
            (method.vtableBaseOffset ?? 0) - vptrMemory.offset,
            byName,
          )
        )
      );
    }
    const names = new Set(candidates.map((method) => method.name));
    if (names.size !== 1) return undefined;
    const arity = candidates[0].parameterTypes.length;
    if (candidates.some((m) => m.parameterTypes.length !== arity)) return;
    if (
      args.length > arity + 1 && !candidates[0].parameterTypes.includes("...")
    ) {
      args.length = arity + 1;
    }

    // A leaf wrapper can forward its untouched entry parameters straight into
    // an indirect call. There are no assignments for ordinary backward call
    // argument recovery to find in that shape, so materialize only parameters
    // whose ABI registers have not been overwritten before the dispatch.
    if (args.length === 0) {
      const expected = 1 + candidates[0].parameterTypes.length;
      const abiRegisters = arch.getArgumentRegisters();
      const receiverIndex = abiRegisters.findIndex((register) =>
        arch.sameRegister(register, receiverRegister)
      );
      for (
        let index = receiverIndex;
        index >= 0 && index < abiRegisters.length &&
        args.length < expected;
        index++
      ) {
        const register = abiRegisters[index];
        if (
          this.previousRegisterDefinition(register, callIndex) !== undefined
        ) break;
        const entry = functionParameterForRegister(
          this.ctx.currentFunctionParams,
          register,
          arch,
        );
        if (!entry) break;
        args.push(
          new VarRefExpr(
            [call.addr, call.endAddr],
            entry.name,
            entry.type,
          ),
        );
      }
    }
    if (args.length === 0) return undefined;
    return {
      receiver: args[0],
      // A resolved method call reads the vtable slot itself. Only consume
      // the adjacent, single-effect load into a call-clobbered register.
      slotAddr: slotLoad.idx + 1 === callIndex &&
          instructionExprs(this.ctx.currentInsts[slotLoad.idx]).length === 1 &&
          !arch.isPreservedByCall(call, target)
        ? this.ctx.currentInsts[slotLoad.idx].addr
        : undefined,
      arity,
      fact: {
        owner: owner || candidates[0]?.owner,
        method: candidates[0].name,
        vtableOffset: offset,
      },
    };
  }

  private hasBaseAt(
    className: string,
    baseName: string,
    offset: number,
    classes: ReadonlyMap<string, CPlusPlusClassFact>,
  ): boolean {
    const pending = [{ name: className, offset }];
    const visited = new Set<string>();
    while (pending.length && visited.size < 256) {
      const current = pending.pop()!;
      if (!Number.isSafeInteger(current.offset) || current.offset < 0) continue;
      if (current.name === baseName && current.offset === 0) return true;
      const key = current.name + "@" + current.offset;
      if (visited.has(key)) continue;
      visited.add(key);
      for (const base of classes.get(current.name)?.bases ?? []) {
        pending.push({ name: base.name, offset: current.offset - base.offset });
      }
    }
    return false;
  }

  recoverCallArgs(callInst: IRInstruction, index?: number): RecoveredArgs {
    if (callInst.forwardsEntryArguments && this.ctx.currentFunctionParams) {
      return {
        args: this.ctx.currentFunctionParams.map((parameter) =>
          new VarRefExpr(
            [callInst.addr, callInst.endAddr],
            parameter.name,
            parameter.type,
          )
        ),
        confidence: "high",
        provenance: ["signature"],
      };
    }
    if (callInst.sourceCall) {
      return {
        args: [...callInst.sourceCall.args],
        confidence: "high",
        provenance: ["instruction-operands"],
      };
    }
    if (callInst.explicitCallArgs) {
      return {
        args: callInst.explicitCallArgs.map((arg) =>
          this.ctx.exprMapper.mapExpr(arg)
        ),
        confidence: "high",
        provenance: ["instruction-operands"],
      };
    }
    const explicitRegisters = callInst.explicitCallArgRegisters;
    if (Array.isArray(explicitRegisters)) {
      const target = this.callTargetName(callInst);
      const method = parseJavaMethodDescriptor(target);
      const registers = method && callInst.mnemonic
        ? dalvikArguments(
          explicitRegisters,
          method,
          callInst.mnemonic.includes("static"),
        )
        : explicitRegisters;
      const recovered: RecoveredArgs = {
        args: registers.map((register: string) =>
          new VarRefExpr(
            [callInst.addr, callInst.endAddr],
            register,
          )
        ),
        confidence: "high",
        provenance: ["instruction-operands"],
      };
      return this.decorateJNIArgs(
        target,
        this.decorateCoreFoundationArgs(target, recovered),
      );
    }

    let argRegNames = [
      ...(callInst.callStorage?.argumentRegisters ??
        this.ctx.callArgRecovery.getArgRegisters()),
    ];
    // An indirect call `blr xN` uses xN as the callee, not an argument. When
    // the target is a low argument register, arguments occupy the registers
    // BEFORE it (args are contiguous from x0), so truncate the scan there —
    // otherwise the loaded function pointer is mis-recovered as an extra arg.
    const target = this.callTargetName(callInst);
    if (target && this.arch.isRegister(target)) {
      const ti = argRegNames.findIndex((r) =>
        this.arch.sameRegister(r, target)
      );
      if (ti >= 0) argRegNames = argRegNames.slice(0, ti);
    }
    const messageInfo = target ? objectiveCMessageSendInfo(target) : undefined;
    if (
      !callInst.objcDispatch?.signature && messageInfo?.embeddedSelector &&
      argRegNames.length > 0
    ) {
      const arity = (messageInfo.embeddedSelector.match(/:/g) || []).length;
      // Selector-specialized stubs receive x0/rdi as the receiver and method
      // arguments from A2 onward; A1 is populated by the stub itself.
      argRegNames = [argRegNames[0], ...argRegNames.slice(2, 2 + arity)];
    } else if (callInst.objcDispatch && !callInst.objcDispatch.signature) {
      const arity = callInst.objcDispatch.selector.match(/:/g)?.length ?? 0;
      argRegNames = argRegNames.slice(0, 2 + arity);
    }
    this.log.debug(
      `recoverCallArgs: call @0x${callInst.addr.toString(16)} argRegNames=${
        argRegNames.join(",")
      }`,
    );

    const idx = index ?? this.ctx.currentInsts.findIndex(
      (i) => i.addr === callInst.addr && i.endAddr === callInst.endAddr,
    );
    if (idx < 0) return this.emptyRecovery();
    const counted = this.recoverCountedVarargs(callInst, idx);
    if (counted) return counted;
    const params = this.ctx.callArgRecovery.callParameters(callInst);
    if (!messageInfo && params?.takesNoArguments) {
      return { args: [], confidence: "high", provenance: ["signature"] };
    }

    const dartArgs = this.recoverDartStackArgs(idx);
    if (dartArgs) return dartArgs;

    // objc_msgSend's ellipsis describes method signatures. Selector
    // arguments still occupy ordinary slots on a stack-varargs ABI.
    const format = formatCall(target);
    const registers = format &&
      this.arch.registerVarargs(callInst);
    const cf = target ? coreFoundationCallInfo(target) : undefined;
    const variadic = format !== undefined || cf?.variadic || params?.variadic ||
      callInst.callSummary?.variadic;
    const onStack = variadic && !messageInfo && !callInst.objcDispatch &&
        !this.ctx.callArgRecovery.usesStackArguments(callInst)
      ? this.variadicOnStack(callInst)
      : undefined;
    const fixed = !onStack
      ? undefined
      : format !== undefined
      ? format.index + 1
      : cf?.variadic
      ? cf.argumentCount
      : params?.types.length;
    if (fixed !== undefined) argRegNames = argRegNames.slice(0, fixed);

    const inputs = [callInst, idx, argRegNames, params?.types] as const;
    if (callInst.objcDispatch) {
      if (
        callInst.objcDispatch.superSetup &&
        !callInst.objcDispatch.floatConstants.size
      ) {
        const snapshot = this.recoverSnapshotArgs(...inputs);
        if (snapshot.args.length === argRegNames.length) {
          snapshot.args[1] = new ConstExpr(
            [callInst.addr, callInst.endAddr],
            callInst.objcDispatch.selector,
          );
          return snapshot;
        }
      }
      return this.recoverScannedArgs(...inputs);
    }
    const scanned = this.recoverScannedArgs(
      ...inputs,
      !!(params?.variadic || callInst.callSummary?.variadic) &&
        !onStack && !messageInfo && !cf,
    );
    // Contiguous outgoing stores supersede old stack slots in the snapshot.
    const recovered = scanned.provenance.includes("stack-stores")
      ? scanned
      : this.mergeArguments(this.recoverSnapshotArgs(...inputs), scanned);
    const entry = callInst.callTargetAddr;
    const count = params?.types.length;
    if (
      entry !== undefined && entry === this.ctx.ir?.addr &&
      callInst.jump === entry && !callInst.sampledCallee &&
      !callInst.conditionalCall && !callInst.tailCall && !variadic &&
      !this.ctx.ir.attributes.variadic &&
      (!params?.exact ||
        params.types.length === this.ctx.currentFunctionParams?.length) &&
      this.ctx.sourceLanguage === "c"
    ) {
      this.recoverSavedArgument(idx, argRegNames, recovered);
    }
    if (
      count && !params.exact && !variadic && !messageInfo &&
      entry !== undefined && callInst.jump === entry &&
      !callInst.sampledCallee &&
      !callInst.conditionalCall && recovered.args.length > count &&
      recovered.args.length <= argRegNames.length &&
      !recovered.provenance.includes("stack-stores") &&
      !recovered.args.slice(count).some((arg) =>
        containsObservableEffect(arg, () => false, true)
      ) &&
      this.ctx.r2?.getOpsAt &&
      overwritesInputs(
        this.arch,
        entry,
        this.ctx.r2.getOpsAt(entry, 8),
        argRegNames.slice(count, recovered.args.length),
      )
    ) {
      recovered.args.length = count;
    }
    const completePrintf = format?.index === 0 && onStack === undefined &&
      !registers;
    if (completePrintf) {
      this.completePrintfArgs(idx, recovered);
    }
    if (this.ctx.sourceLanguage === "c") {
      recovered.args.forEach((arg, i) => {
        if (
          argRegNames[i] && (arg instanceof BinaryExpr ||
            arg instanceof VarRefExpr && this.arch.isStackPointer(arg.name))
        ) {
          const pointer = !!parseCTypeShape(params?.types[i])?.pointerDepth;
          // Even without a prototype, an exact frame address can refer
          // to storage that subsequent loads already name as a local.
          if (
            pointer ||
            someAst(
              arg,
              (n) => n instanceof VarRefExpr && this.arch.isStackBase(n.name),
            )
          ) {
            recovered.args[i] = this.stackArgument(
              idx,
              argRegNames[i],
              pointer ? true : "mapped",
            ) ?? arg;
          }
        }
      });
    }
    // ABIs whose argument registers never alias the return register (win64:
    // rcx/rdx/r8/r9 vs rax) surface a preceding call's result as a bare
    // return-register read after `mov rdx, rax`. Substitute the producing
    // call so the value chain stays visible.
    if (
      completePrintf || recovered !== scanned ||
      scanned.provenance.includes("stack-stores")
    ) {
      const consumed = new Set<number>(recovered.consumedAddrs ?? []);
      this.resolveReturnRegisterArgReads(recovered.args, idx, consumed);
      if (consumed.size > 0) recovered.consumedAddrs = [...consumed];
    }
    if (fixed !== undefined && recovered.args.length === fixed) {
      this.appendVarargSpills(idx, recovered);
    } else if (
      this.ctx.sourceLanguage === "c" && this.arch.arm.literalPool &&
      argRegNames.join() === "r0,r1,r2,r3" && this.ctx.r2 &&
      this.ctx.instructionBlocks && !onStack && !registers && target
    ) {
      const pair = armFormatPair(
        this.ctx.r2,
        this.ctx.currentInsts,
        idx,
        this.ctx.instructionBlocks,
        target,
        recovered.args,
        !!params?.exact && !params.variadic,
      );
      if (pair) {
        const spills = pair.stackWords ? this.varargSpills(idx) : undefined;
        const tail = Array.from(
          { length: pair.stackWords },
          (_, i) => spills?.get(4 * i),
        );
        if (
          tail.every((v): v is VarargSpill => {
            if (!v) return false;
            const reads = machineReads(v.arg, this.arch);
            if (!reads.length) return true;
            const start = this.ctx.currentInsts.findIndex((i) =>
              i.addr === v.consumedAddr
            );
            return start >= 0 &&
              !inputsChanged(
                this.ctx.currentInsts,
                this.arch,
                start + 1,
                idx,
                reads,
              );
          })
        ) {
          recovered.args.splice(pair.first, 4 - pair.first, pair.value);
          recovered.argumentStorage = argRegNames.slice(0, pair.first);
          for (const spill of tail) this.appendSpill(recovered, spill);
        }
      }
    } else if (format && registers && !onStack) {
      const literal = recovered.args[format.index];
      if (literal instanceof ConstExpr && typeof literal.value === "string") {
        const slots = formatArguments(literal.value, format.input);
        if (slots) {
          this.completeVariadicRegisterArgs(
            idx,
            format.index + 1,
            slots,
            registers,
            argRegNames,
            recovered,
          );
        }
      }
    }
    this.resolveSpilledResult(idx, recovered);
    return this.decorateJNIArgs(
      target,
      this.decorateCoreFoundationArgs(target, recovered),
    );
  }

  // A recursive call can pass a register unchanged while saving it
  // across the call. A back edge may have reloaded it, so read the
  // actual spill rather than assuming it still holds the entry value.
  private recoverSavedArgument(
    index: number,
    registers: string[],
    recovered: RecoveredArgs,
  ) {
    const { currentInsts, currentFunctionParams: params, instructionBlocks } =
      this.ctx;
    const slot = recovered.args.length;
    const save = currentInsts[index - 1];
    if (
      !save || !params || slot + 1 !== params.length ||
      params.some((p, i) => !registers[i] || p.storage !== registers[i]) ||
      !instructionBlocks?.has(save.addr) ||
      !localRegion(currentInsts, index, instructionBlocks)(save) ||
      save.opcode !== IROpcode.Assign || instructionExprs(save).length !== 1 ||
      save.endAddr !== currentInsts[index].addr
    ) return;
    const e = save.expr;
    if (
      !(e instanceof AssignExpression && e.src instanceof RegisterExpression)
    ) return;
    const ref = storeReference(save, e);
    const src = e.src.register;
    if (
      !ref || ref.hardwareRegister || !hasFixedBaseOffset(ref) ||
      !this.arch.isStackBase(ref.base.name) ||
      !this.arch.registerWriteDefines(src.name, registers[slot]) ||
      src.size !== params[slot].type?.size || memoryBitWidth(ref) !== src.size
    ) return;
    const local = this.ctx.localVarMap.getMemoryRef(ref);
    if (!local) return;
    recovered.args.push(
      new VarRefExpr([save.addr, save.endAddr], local, params[slot].type),
    );
    recovered.provenance.push("local-store");
  }

  /** The initial scan is in general-register order. A floating
   * argument may precede an already recovered integer or call result. */
  private completeVariadicRegisterArgs(
    callIdx: number,
    fixed: number,
    slots: FormatArgument[],
    layout: RegisterVarargs,
    general: string[],
    recovered: RecoveredArgs,
  ): void {
    if (slots.some(({ slot }) => slot === FormatSlot.LongDouble)) return;
    const arch = this.arch;
    const generalValues = recovered.args;
    recovered.args = generalValues.slice(0, fixed);
    const widths = new Map<number, number>();
    const stride = arch.stackSlotSize();
    let offset = layout.stackOffset;
    let integer = fixed, floating = 0;
    const locations: ({ register: string; value?: ExprNode } | number)[] = [];
    for (const { slot } of slots) {
      const fp = slot === FormatSlot.Double;
      const index = layout.sharedPositions
        ? fixed + locations.length
        : fp
        ? floating++
        : integer++;
      const register = (fp ? layout.floating : general)[index];
      if (register) {
        locations.push({
          register,
          value: fp ? undefined : generalValues[index],
        });
      } else {
        // Either bank can overflow first. A promoted int may occupy only
        // part of its slot, even though the next slot uses the full stride.
        if (slot === FormatSlot.Int && layout.intBits) {
          widths.set(offset, layout.intBits);
        }
        locations.push(offset);
        offset += stride;
      }
    }
    const spills = offset === layout.stackOffset
      ? undefined
      : this.varargSpills(callIdx, widths);
    for (const location of locations) {
      if (typeof location === "number") {
        const spill = spills?.get(location);
        if (!spill) break;
        this.appendSpill(recovered, spill);
        continue;
      }
      const { register } = location;
      const value = location.value ?? this.mapArgExpr(
        new RegisterExpression(
          new IRRegister(register, arch.registerBitWidth(register)),
        ),
      );
      if (!value) break;
      recovered.args.push(value);
    }
  }

  /**
   * Dart AOT calls pass arguments on the Dart stack (x15), first argument at
   * the highest address: `stp a0, a1, [x15, -16]!; ...; bl f`. Replay the x15
   * adjustments since the previous control transfer and return the slots
   * pushed below the starting stack pointer, in argument order. Calls with no
   * pushes (allocation and runtime stubs) keep register recovery.
   */
  private recoverDartStackArgs(callIdx: number): RecoveredArgs | undefined {
    const arch = this.arch;
    if (!arch.isStackPointer("x15") || arch.isStackPointer("sp")) return;
    if (!this.ctx.r2?.isDartSnapshot?.()) return;
    const insts = this.ctx.currentInsts;
    const block = this.ctx.instructionBlocks?.get(insts[callIdx].addr);
    let start = callIdx;
    while (start > 0 && callIdx - start < 64) {
      const prev = insts[start - 1];
      if (
        prev.isCall() || prev.opcode === IROpcode.Jmp ||
        prev.opcode === IROpcode.CJmp || prev.opcode === IROpcode.Ret ||
        (block !== undefined &&
          this.ctx.instructionBlocks?.get(prev.addr) !== block)
      ) break;
      start--;
    }
    const isSp = (e: unknown) =>
      e instanceof RegisterExpression && arch.isStackPointer(e.register.name);
    const slots = new Map<number, { value: IRExpression; index: number }>();
    // Displacement of x15 (and of temporaries derived from it) relative to
    // the window start; pushes are the slots below the highest x15 seen, so a
    // preceding call's `add x15, x15, n` cleanup does not shift the baseline.
    let disp = 0;
    let top = 0;
    const derived = new Map<string, number>();
    const spOffset = (e: IRExpression): number | undefined => {
      if (isSp(e)) return disp;
      if (e instanceof RegisterExpression) return derived.get(e.register.name);
      if (
        e instanceof BinaryOpExpression &&
        e.right instanceof ConstantExpression &&
        typeof e.right.constant.value === "number"
      ) {
        const base = spOffset(e.left);
        if (base === undefined) return undefined;
        if (e.op === BinaryOperator.Sub) return base - e.right.constant.value;
        if (e.op === BinaryOperator.Add) return base + e.right.constant.value;
      }
      return undefined;
    };
    // Values defined inside the window, so `x16 = x27 + 0xb000; x16 =
    // [x16 + 0x530]` pushes `[x27 + 0xb530]` (a pool slot) rather than x16.
    const defs = new Map<string, IRExpression>();
    const constant = (e: IRExpression): number | undefined => {
      if (e instanceof ConstantExpression) {
        return typeof e.constant.value === "number"
          ? e.constant.value
          : undefined;
      }
      if (!(e instanceof BinaryOpExpression)) return undefined;
      const l = constant(e.left), r = constant(e.right);
      if (l === undefined || r === undefined) return undefined;
      switch (e.op) {
        case BinaryOperator.Add:
          return l + r;
        case BinaryOperator.Sub:
          return l - r;
        case BinaryOperator.Shl:
          return r < 32 ? l * 2 ** r : undefined;
        case BinaryOperator.Or:
          return l | r;
        default:
          return undefined;
      }
    };
    // `reg + delta` view of an address expression through in-window defs.
    const decompose = (
      e: IRExpression,
      depth = 0,
    ): { reg?: IRRegister; delta: number } | undefined => {
      if (depth > 8) return undefined;
      const c = constant(e);
      if (c !== undefined) return { delta: c };
      if (e instanceof RegisterExpression) {
        const def = defs.get(e.register.name);
        if (def && !(def instanceof MemoryExpression)) {
          const inner = decompose(def, depth + 1);
          if (inner) return inner;
        }
        return { reg: e.register, delta: 0 };
      }
      if (e instanceof BinaryOpExpression && e.op === BinaryOperator.Add) {
        const l = decompose(e.left, depth + 1);
        const r = decompose(e.right, depth + 1);
        if (!l || !r || (l.reg && r.reg)) return undefined;
        return { reg: l.reg ?? r.reg, delta: l.delta + r.delta };
      }
      return undefined;
    };
    const substitute = (e: IRExpression): IRExpression => {
      if (e instanceof RegisterExpression) {
        return defs.get(e.register.name) ?? e;
      }
      if (e instanceof MemoryExpression && hasFixedBaseOffset(e.memref)) {
        const at = decompose(new RegisterExpression(e.memref.base));
        if (at && at.reg?.name !== e.memref.base.name) {
          const memref = Object.assign(
            Object.create(Object.getPrototypeOf(e.memref)),
            e.memref,
          ) as IRMemoryRef;
          memref.base = at.reg; // undefined: an absolute (pool) address
          memref.offset = e.memref.offset + at.delta;
          return new MemoryExpression(memref);
        }
      }
      return e;
    };
    for (let k = start; k < callIdx; k++) {
      for (const effect of instructionExprs(insts[k])) {
        if (!(effect instanceof AssignExpression)) continue;
        const { dst, src } = effect;
        if (dst instanceof RegisterExpression && !isSp(dst)) {
          defs.set(dst.register.name, substitute(src));
        }
        if (dst instanceof RegisterExpression) {
          const off = spOffset(src);
          if (isSp(dst)) {
            if (off === undefined) return;
            disp = off;
            top = Math.max(top, disp);
          } else if (off !== undefined) {
            derived.set(dst.register.name, off);
          } else {
            derived.delete(dst.register.name);
          }
          continue;
        }
        if (dst instanceof MemoryExpression && dst.memref.base) {
          const base = isSp(new RegisterExpression(dst.memref.base))
            ? disp
            : derived.get(dst.memref.base.name);
          if (base === undefined) continue;
          if (!hasFixedBaseOffset(dst.memref)) {
            slots.clear();
            continue;
          }
          slots.set(base + dst.memref.offset, {
            value: substitute(src),
            index: k,
          });
        }
      }
    }
    const ordered = [...slots.entries()]
      .filter(([at]) => at >= disp && at < top)
      .sort((a, b) => b[0] - a[0]);
    if (ordered.length === 0) return;
    // A pushed register still holding its value at the call reads better as
    // that value (`"ph0wn{"`, a field load) than as the scratch register.
    const snapshot = snapshotBefore(this.ctx.argSnapshots, insts[callIdx]);
    const valueOf = (slot: { value: IRExpression; index: number }) => {
      const reg = slot.value instanceof RegisterExpression
        ? slot.value.register.name
        : undefined;
      if (reg && snapshot) {
        const aliases = arch.registerViews(reg);
        const expr = insts.slice(slot.index + 1, callIdx).some((inst) =>
            someRegisterWrite(inst, (name) =>
              aliases.has(name))
          )
          ? undefined
          : this.arch.registerValue(snapshot.regs, reg);
        const chased = expr && this.chaseSnapshotValue(snapshot, expr);
        if (
          chased &&
          !readsStaleValue(
            chased,
            this.ctx.currentInsts,
            callIdx,
            this.arch,
          )
        ) {
          const mapped = this.mapArgExpr(chased);
          if (mapped !== undefined) return mapped;
        }
      }
      return this.mapArgExpr(slot.value);
    };
    const args = ordered.map(([, slot]) => valueOf(slot));
    // A pushed x0 right after another call is that call's result: nest the
    // producer so the chain reads `print(createFromCharCodes(...))`.
    const consumed = new Set(ordered.map(([, slot]) => insts[slot.index].addr));
    this.resolveReturnRegisterArgReads(args, callIdx, consumed);
    return {
      args,
      confidence: "high",
      provenance: ["stack-stores"],
      consumedAddrs: [...consumed],
    };
  }

  /** Map an argument expression, optionally suppressing string-literal decode. */
  private mapArgExpr(expr: IRExpression, suppressString?: boolean): ExprNode {
    const mapper = this.ctx.exprMapper;
    const address = this.ctx.callArgRecovery.recompile?.stackObjects.get(expr);
    if (address) return address;
    const prev = mapper.suppressStringLiteral;
    mapper.suppressStringLiteral = !!suppressString;
    try {
      return mapper.mapExpr(expr);
    } finally {
      mapper.suppressStringLiteral = prev;
    }
  }

  /** Map an argument operand, optionally suppressing string-literal decode. */
  private mapArgOperand(op: IROperand, suppressString?: boolean): ExprNode {
    const mapper = this.ctx.exprMapper;
    const prev = mapper.suppressStringLiteral;
    mapper.suppressStringLiteral = !!suppressString;
    try {
      return mapper.mapOperand(op);
    } finally {
      mapper.suppressStringLiteral = prev;
    }
  }

  private recoverScannedArgs(
    callInst: IRInstruction,
    callIdx: number,
    argRegNames: string[],
    paramTypes?: (string | undefined)[],
    registerVarargs = false,
  ): RecoveredArgs {
    const provenance: CallSiteProvenance[] = [];
    const recovery = this.ctx.callArgRecovery;
    const scan: ArgumentScan = {
      insts: this.ctx.currentInsts,
      callIdx,
      paramTypes,
      mapExpr: (expr, suppress, at) =>
        this.ctx.exprMapper.atInstruction(
          at,
          () => this.mapArgExpr(expr, suppress),
        ),
      mapOperand: (op, suppress) => this.mapArgOperand(op, suppress),
    };
    if (recovery.usesStackArguments(callInst)) {
      let stack = recovery.recoverStackStoreArgs(scan);
      if (!stack.args.length) stack = recovery.recoverPushedArgs(scan);
      if (stack.args.length) {
        return {
          ...stack,
          confidence: "medium",
          provenance: ["scan-fallback", "stack-stores"],
        };
      }
    }

    provenance.push("scan-fallback");
    const target = this.callTargetName(callInst) || "";
    const messageInfo = objectiveCMessageSendInfo(target);
    const isObjCMessage = messageInfo !== undefined;
    const coreFoundation = coreFoundationCallInfo(target);
    const jni = jniDispatchCallInfo(target);
    const dispatch = callInst.objcDispatch;
    const entry = callInst.callTargetAddr;
    const outgoing = this.arch.isRegister(target) ||
        entry !== undefined && entry === callInst.jump
      ? recovery.armOutgoingWord(
        scan,
        argRegNames,
        this.ctx.instructionBlocks,
        entry,
      )
      : undefined;
    const probeArgs = outgoing || dispatch || messageInfo?.embeddedSelector
      ? argRegNames.length
      : isObjCMessage
      ? objectiveCMessageProbeArgumentCount(target)
      : coreFoundation
      ? coreFoundation.argumentCount
      : jni
      ? jni.argumentCount
      // The first two slots may be the last ones set. A later source
      // register can already be stale in the snapshot, so scan through
      // the fixed parameters even when the call has a variadic tail.
      : Math.max(2, Math.min(paramTypes?.length ?? 0, argRegNames.length));
    let found = recovery.recoverRegisterArgs(scan, {
      candidateRegisters: argRegNames,
      minimumArgs: probeArgs,
      registerVarargs,
      blocks: this.ctx.instructionBlocks,
      requiredRegisters: isObjCMessage
        ? argRegNames
        : coreFoundation
        ? argRegNames.slice(0, coreFoundation.argumentCount)
        : jni
        ? argRegNames.slice(0, jni.argumentCount)
        : undefined,
    });
    // On AAPCS64 a split address setup (ADRP/ADD) may separate the
    // fixed arguments from an earlier register vararg. A literal format
    // supplies the required slots even without a floating-bank layout.
    const format = formatCall(target);
    if (
      format && this.arch.arm.aarch64 && !this.arch.registerVarargs(callInst) &&
      this.variadicOnStack(callInst) === false &&
      format.index < argRegNames.length
    ) {
      const literal = recovery.getFoundRegister(
        found,
        argRegNames[format.index],
      );
      const slots =
        literal instanceof ConstExpr && typeof literal.value === "string"
          ? formatArguments(literal.value, format.input)
          : undefined;
      if (
        slots?.every((s) =>
          s.slot === FormatSlot.Int || s.slot === FormatSlot.General
        )
      ) {
        const count = format.index + 1 + slots.length;
        if (
          count > probeArgs && count <= argRegNames.length &&
          argRegNames.slice(0, count).some((reg) =>
            !recovery.getFoundRegister(found, reg)
          )
        ) {
          found = recovery.recoverRegisterArgs(scan, {
            candidateRegisters: argRegNames.slice(0, count),
            minimumArgs: count,
            blocks: this.ctx.instructionBlocks,
          });
        }
      }
    }
    // A callee with a known arity reads argument registers the function
    // never touched as its own parameters (`call add_one` right at entry
    // passes argc through rdi).
    if (dispatch) {
      if (!messageInfo?.embeddedSelector) {
        found.set(
          "x1",
          new ConstExpr([callInst.addr, callInst.endAddr], dispatch.selector),
        );
      }
      for (const [register, value] of dispatch.floatConstants) {
        const type = dispatch.signature?.parameters.find((p) =>
          p.register === register
        )?.type;
        found.set(
          register,
          new ConstExpr([callInst.addr, callInst.endAddr], value, type),
        );
      }
    }
    const arity = dispatch ? probeArgs : jni?.argumentCount ??
      paramTypes?.length;
    // An unknown indirect call can leave A0 untouched while explicitly
    // preparing A1. Fill that leading gap from a proved entry parameter,
    // keeping the existing two-slot scan bound rather than interpreting
    // unrelated arithmetic in later argument registers as extra arguments.
    const indirectEntryArity = !arity && probeArgs === 2 &&
        this.arch.isRegister(target) &&
        recovery.getFoundRegister(found, argRegNames[1]) &&
        !recovery.getFoundRegister(found, argRegNames[0]) &&
        this.isStraightLineEntryPrefix(callIdx)
      ? probeArgs
      : undefined;
    if (arity || indirectEntryArity) {
      this.seedUntouchedEntryArguments(
        found,
        callIdx,
        argRegNames.slice(0, arity ?? indirectEntryArity),
        provenance,
      );
    }
    if (
      arity && !dispatch && !jni && !messageInfo && !coreFoundation &&
      this.ctx.sourceLanguage === "c" && !callInst.conditionalCall
    ) {
      const block = this.ctx.basicBlocks?.get(callInst.addr);
      if (
        block && block.instructions[0] === callInst &&
        block.predecessors.size > 1 && this.ctx.currentInsts[0] !== callInst
      ) {
        for (const [index, slot] of argRegNames.slice(0, arity).entries()) {
          // A preceding aggregate or floating parameter can change the
          // register assignment. Only follow a leading pointer sequence.
          if (!parseCTypeShape(paramTypes?.[index])?.pointerDepth) break;
          if (recovery.getFoundRegister(found, slot)) continue;
          if (this.joinedPointerArgument(block, slot)) {
            found.set(
              slot,
              new VarRefExpr([callInst.addr, callInst.endAddr], slot),
            );
          }
        }
      }
    }
    this.resolveJoinedEntryArguments(found, callInst, provenance);
    if (found.size > 0) provenance.push("register-defs");
    this.log.debug(
      `recoverCallArgs: scanned ${
        [...found].map(([reg, arg]) => `${reg}=${arg}`).join(",")
      }`,
    );

    const consumedAddrs = new Set<number>();
    this.recoverCallResultArgument(
      found,
      callIdx,
      argRegNames,
      provenance,
      consumedAddrs,
    );
    this.recoverConditionalArg(found, callIdx, argRegNames, provenance);

    const first = argRegNames[0];
    if (
      argRegNames.length > 1 && !callInst.callSummary?.variadic &&
      !callInst.conditionalCall &&
      !recovery.getFoundRegister(found, first) &&
      recovery.getFoundRegister(found, argRegNames[1]) &&
      this.firstArgumentReachesCall(
        callInst,
        argRegNames,
        arity,
        !!parseCTypeShape(paramTypes?.[0])?.pointerDepth,
      )
    ) {
      found.set(
        first,
        new VarRefExpr([callInst.addr, callInst.endAddr], first),
      );
    }
    let args = recovery.buildArgList(
      found,
      indirectEntryArity
        ? argRegNames.slice(0, indirectEntryArity)
        : argRegNames,
    );
    if (outgoing && args.length === argRegNames.length) {
      args.push(outgoing);
      provenance.push("stack-stores");
    }
    const message = isObjCMessage
      ? decodeObjectiveCMessage(
        new CallExpr([callInst.addr, callInst.endAddr], target, args),
      )
      : undefined;
    if (
      message && !dispatch && !messageInfo?.embeddedSelector &&
      message.requiredCallArgs > args.length
    ) {
      found = recovery.recoverRegisterArgs(scan, {
        candidateRegisters: argRegNames,
        minimumArgs: message.requiredCallArgs,
        requiredRegisters: argRegNames.slice(0, message.requiredCallArgs),
      });
      this.recoverCallResultArgument(
        found,
        callIdx,
        argRegNames,
        provenance,
        consumedAddrs,
      );
      this.recoverConditionalArg(found, callIdx, argRegNames, provenance);
      args = recovery.buildArgList(found, argRegNames);
    }
    // ABIs whose argument registers never alias the return register (win64:
    // rcx/rdx/r8/r9 vs rax) surface a preceding call's result as a bare
    // return-register read after `mov rdx, rax`. Substitute the producing
    // call so the value chain stays visible.
    this.resolveReturnRegisterArgReads(args, callIdx, consumedAddrs);
    this.log.debug(
      `recoverCallArgs: returning args=${
        args.map((a) => a.toString()).join(",")
      }`,
    );
    return {
      args,
      confidence: this.confidenceForProvenance(args, provenance),
      provenance,
      consumedAddrs: consumedAddrs.size > 0 ? [...consumedAddrs] : undefined,
    };
  }

  private decorateCoreFoundationArgs(
    target: string | undefined,
    recovered: RecoveredArgs,
  ): RecoveredArgs {
    if (!target) return recovered;
    const info = coreFoundationCallInfo(target);
    if (!info) return recovered;

    if (!info.variadic) {
      recovered.args = recovered.args.slice(0, info.argumentCount);
    }
    recovered.args = recovered.args.map((arg, index) => {
      if (!(arg instanceof ConstExpr) || typeof arg.value !== "number") {
        return arg;
      }
      const name = coreFoundationArgumentConstantName(
        target,
        index,
        arg.value,
      );
      return name ? new VarRefExpr(arg.addrRange, name, arg.typeInfo) : arg;
    });
    for (
      const aggregate of [...(info.aggregateArguments || [])].sort((a, b) =>
        b.start - a.start
      )
    ) {
      if (aggregate.start + aggregate.count > recovered.args.length) continue;
      const slots = recovered.args.splice(aggregate.start, aggregate.count);
      const start = slots[0]?.addrRange?.[0] ?? 0;
      const end = slots[slots.length - 1]?.addrRange?.[1] ?? start;
      recovered.args.splice(
        aggregate.start,
        0,
        new CallExpr([start, end], aggregate.constructor, slots),
      );
    }
    return recovered;
  }

  private decorateJNIArgs(
    target: string | undefined,
    recovered: RecoveredArgs,
  ): RecoveredArgs {
    if (!target) return recovered;
    const info = jniDispatchCallInfo(target);
    if (!info) return recovered;

    if (!info.variadic) {
      recovered.args = recovered.args.slice(0, info.argumentCount);
    }
    recovered.args = recovered.args.map((arg, index) => {
      if (!(arg instanceof ConstExpr) || typeof arg.value !== "number") {
        return arg;
      }
      const name = jniArgumentConstantName(target, index, arg.value);
      return name ? new VarRefExpr(arg.addrRange, name, arg.typeInfo) : arg;
    });
    return recovered;
  }

  /**
   * A call near function entry may use an ABI input without first assigning
   * it. Reaching-def snapshots represent that as unknown, so seed the source
   * parameter only while the register has not been written or call-clobbered.
   */
  private seedUntouchedEntryArguments(
    found: Map<string, ExprNode>,
    callIdx: number,
    requiredRegisters: string[],
    provenance: CallSiteProvenance[],
  ): void {
    const recovery = this.ctx.callArgRecovery;
    const arch = this.arch;
    const addr = this.ctx.currentInsts[callIdx].addr;
    for (const register of requiredRegisters) {
      if (recovery.getFoundRegister(found, register)) continue;
      const parameter = functionParameterForRegister(
        this.ctx.currentFunctionParams,
        register,
        arch,
      );
      if (!parameter) continue;
      const def = this.previousRegisterDefinition(register, callIdx);
      if (def === null && this.ctx.ir) {
        // A branch stops the linear scan. Require the entry value on every incoming path.
        this.entryReads ??= visitEntryReads(
          this.ctx.ir,
          arch,
          arch.getArgumentRegisters(),
        );
        if (!this.entryReads.get(addr)?.has(register)) continue;
      } else if (def !== undefined) continue;
      found.set(
        register,
        new VarRefExpr([0, 0], parameter.name, parameter.type),
      );
      if (!provenance.includes("entry-parameter")) {
        provenance.push("entry-parameter");
      }
    }
  }

  /**
   * The scan keeps a raw register when its last definition sits behind a
   * join, trusting each path's own assignment to carry the value. A path
   * that never assigns it carries the entry value instead, which no
   * statement spells (`if (!init) { x21 = x0; f(); x0 = x21; } g(x0)`).
   * When reaching definitions prove every path delivers the entry value,
   * pass that parameter. Full-width copies to a different argument slot
   * also carry the entry value, even if a later call reuses that slot.
   */
  private resolveJoinedEntryArguments(
    found: Map<string, ExprNode>,
    callInst: IRInstruction,
    provenance: CallSiteProvenance[],
  ): void {
    const snapshot = snapshotBefore(this.ctx.argSnapshots, callInst);
    if (!snapshot) return;
    for (const [register, arg] of found) {
      if (
        !(arg instanceof VarRefExpr) ||
        !this.arch.sameRegister(arg.name, register)
      ) continue;
      const value = this.arch.registerValue(snapshot.regs, register);
      if (!(value instanceof RegisterExpression) || !value.register.entry) {
        continue;
      }
      const width = this.arch.registerBitWidth(register);
      if (
        !this.arch.sameRegister(value.register.name, register) &&
        (!width ||
          this.arch.registerBitWidth(value.register.name) !== width)
      ) continue;
      const mapped = this.mapArgExpr(value);
      if (
        !(mapped instanceof VarRefExpr) ||
        this.arch.isRegister(mapped.name)
      ) continue;
      found.set(register, mapped);
      if (!provenance.includes("entry-parameter")) {
        provenance.push("entry-parameter");
      }
    }
  }

  // A shared call block can have a different pointer on each edge.
  // Read its ABI slot, retaining the assignments along the incoming paths.
  private joinedPointerArgument(block: IRBasicBlock, slot: string): boolean {
    const arch = this.arch, bits = arch.stackSlotSize() * 8;
    if (arch.registerBitWidth(slot) !== bits) return false;
    const overlaps = arch.registerViews(slot);
    for (const pred of block.predecessors) {
      if (pred === block) return false;
      let defined = false;
      for (let i = pred.instructions.length - 1; i >= 0; i--) {
        const inst = pred.instructions[i];
        if (
          inst.isCall() || inst.isReturn() || inst.sourceStatement ||
          inst.opcode === IROpcode.Invalid || inst.opcode === IROpcode.Trap ||
          inst.unlifted?.length || inst.syscallClobbers ||
          instructionHasStateBarrier(inst)
        ) return false;
        if (!someRegisterWrite(inst, (name) => overlaps.has(name))) continue;
        const copy = inst.expr;
        if (
          inst.opcode !== IROpcode.Assign ||
          instructionExprs(inst).length !== 1 ||
          !(copy instanceof AssignExpression &&
            copy.dst instanceof RegisterExpression) ||
          copy.dst.register.name !== slot || copy.dst.register.size !== bits ||
          !(copy.src instanceof RegisterExpression &&
            copy.src.register.size === bits)
        ) return false;
        defined = true;
        break;
      }
      if (!defined) return false;
    }
    return true;
  }

  // A unique predecessor may already have
  // loaded the pointer or tested a returned pointer before preparing the
  // remaining arguments. Refer to its register to avoid replaying the load.
  private firstArgumentReachesCall(
    call: IRInstruction,
    args: string[],
    arity: number | undefined,
    pointer: boolean,
  ): boolean {
    if (arity !== undefined && (arity < 2 || arity > args.length)) return false;
    const start = this.ctx.instructionBlocks?.get(call.addr);
    const block = start === undefined
      ? undefined
      : this.ctx.basicBlocks?.get(start);
    if (!block || block.predecessors.size !== 1) return false;
    const arch = this.arch;
    const first = args[0];
    const bits = arch.stackSlotSize() * 8;
    if (arch.registerBitWidth(first) !== bits) return false;
    const overlaps = arch.registerViews(first);
    const pending = new Set(args.slice(1, arity));
    for (const inst of block.instructions) {
      if (inst.addr === call.addr) break;
      const effect = inst.expr;
      if (
        inst.isCall() || inst.isJump() || inst.unlifted?.length ||
        instructionHasStateBarrier(inst) ||
        instructionExprs(inst).length !== 1 ||
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression)
      ) return false;
      const dst = effect.dst.register.name;
      if (overlaps.has(dst)) return false;
      const arg = args.find((name) => arch.registerWriteDefines(dst, name));
      if (!arg || !pending.delete(arg)) return false;
    }
    if (arity !== undefined && pending.size || pending.has(args[1])) {
      return false;
    }
    const [pred] = block.predecessors;
    const branch = pred.instructions.at(-1);
    if (!branch?.isJump() || branch.unlifted?.length || pred === block) {
      return false;
    }
    const test = checkedCallResult(pred, arch);
    if (test) {
      return test.op === BinaryOperator.Eq && branch.fail === start &&
        test.reg.size === bits && arch.sameRegister(test.reg.name, first);
    }
    if (!pointer || !arity || this.ctx.sourceLanguage !== "c") return false;
    for (let k = pred.instructions.length - 2; k >= 0; k--) {
      const inst = pred.instructions[k];
      if (
        inst.isCall() || inst.unlifted?.length ||
        instructionHasStateBarrier(inst)
      ) {
        return false;
      }
      const effects = instructionExprs(inst);
      if (!effects.length) return false;
      for (const effect of effects.slice().reverse()) {
        if (!(effect instanceof AssignExpression)) return false;
        if (!(effect.dst instanceof RegisterExpression)) continue;
        const dst = effect.dst.register.name;
        if (overlaps.has(dst)) {
          return arch.sameRegister(dst, first) &&
            arch.registerBitWidth(dst) === bits &&
            effect.dst.register.size === bits &&
            effect.src instanceof MemoryExpression &&
            effect.src.integer?.bits === bits;
        }
      }
    }
    return false;
  }

  private isStraightLineEntryPrefix(callIdx: number): boolean {
    const call = this.ctx.currentInsts[callIdx];
    const block = this.ctx.instructionBlocks?.get(call.addr);
    if (
      this.ctx.basicBlocks &&
      (block === undefined ||
        this.ctx.basicBlocks.get(block)?.predecessors.size !== 0)
    ) return false;
    if (
      !this.ctx.basicBlocks &&
      this.ctx.currentInsts.some((inst) => inst.isJump())
    ) return false;
    return this.ctx.currentInsts.slice(0, callIdx).every((inst) =>
      !inst.isCall() && !inst.isJump() && !inst.isReturn() &&
      !instructionHasStateBarrier(inst) && !inst.unlifted?.length &&
      (!this.ctx.instructionBlocks ||
        this.ctx.instructionBlocks.get(inst.addr) === block) &&
      !instructionExprs(inst).some((effect) =>
        effect instanceof ConditionalEffectExpression
      )
    );
  }

  private variadicOnStack(call: IRInstruction): boolean | undefined {
    return call.callSummary?.variadicOnStack ??
      (this.arch.registerVarargs(call)
        ? false
        : this.ctx.r2?.variadicOnStack?.());
  }

  /** Each slot has its own evidence. A literal format in one slot must
   * never displace a producing call or conditional move in another. */
  private mergeArguments(
    snapshot: RecoveredArgs,
    scan: RecoveredArgs,
  ): RecoveredArgs {
    if (!snapshot.args.length) return scan;
    if (!scan.args.length) return snapshot;
    const args = snapshot.args.slice();
    let fromScan = 0;
    for (const [i, candidate] of scan.args.entries()) {
      if (!args[i] || this.preferScan(args[i], candidate)) {
        args[i] = candidate;
        fromScan++;
      }
    }
    if (!fromScan) return snapshot;
    if (fromScan === args.length) return scan;
    return {
      ...scan,
      args,
      provenance: [...new Set([...snapshot.provenance, ...scan.provenance])],
    };
  }

  private preferScan(value: ExprNode, candidate: ExprNode): boolean {
    if (candidate instanceof CallExpr || candidate instanceof ConditionalExpr) {
      return true;
    }
    const literal = (arg: ExprNode) =>
      arg instanceof ConstExpr && typeof arg.value === "string" ||
      arg instanceof VarRefExpr && arg.name.startsWith("str.");
    if (literal(value)) return false;
    if (literal(candidate)) return true;
    const raw = (arg: ExprNode) => {
      if (arg instanceof UnaryExpr && arg.op === UnaryOperator.AddressOf) {
        arg = arg.operand;
      }
      return arg instanceof VarRefExpr &&
        this.arch.isRegister(arg.name) &&
        !this.ctx.currentFunctionParams?.some((param) =>
          param.name === arg.name
        );
    };
    if (raw(candidate)) return false;
    return raw(value) ||
      value instanceof ConstExpr && !(candidate instanceof ConstExpr);
  }

  /** Follow full-width copies of a stack address within this block.
   * Reaching definitions may have already expanded the frame pointer. */
  private stackArgument(
    index: number,
    reg: string,
    pointerArgument: boolean | "mapped" = false,
  ): ExprNode | undefined {
    const {
      currentInsts: insts,
      instructionBlocks,
      callArgRecovery,
      exprMapper,
    } = this.ctx;
    const aggregates = callArgRecovery.recompile?.stackObjects;
    if (!aggregates?.size && !pointerArgument) return;
    const arch = this.arch;
    const start = instructionBlocks?.get(insts[index].addr);
    if (start === undefined) return;
    for (
      let i = index - 1;
      i >= 0 && instructionBlocks?.get(insts[i].addr) === start;
      i--
    ) {
      const inst = insts[i];
      if (
        inst.isCall() || inst.isJump() || instructionHasStateBarrier(inst) ||
        inst.unlifted?.length
      ) return;
      for (const effect of instructionExprs(inst).slice().reverse()) {
        if (!(effect instanceof AssignExpression)) return;
        if (!(effect.dst instanceof RegisterExpression)) continue;
        const dst = effect.dst.register;
        if (pointerArgument === "mapped" && arch.isStackBase(dst.name)) return;
        if (!arch.sameRegister(dst.name, reg)) continue;
        if (dst.name !== reg || dst.size !== arch.stackSlotSize() * 8) return;
        const address = aggregates?.get(effect.src) ??
          (pointerArgument && effect.src instanceof BinaryOpExpression
            ? exprMapper.stackObjectAddress(effect.src, pointerArgument)
            : undefined);
        // A direct SP copy addresses the slot at offset zero. Require a
        // named object so the argument agrees with loads and stores.
        if (
          pointerArgument && effect.src instanceof RegisterExpression &&
          effect.src.register.size === dst.size &&
          arch.isStackPointer(effect.src.register.name)
        ) {
          return exprMapper.stackObjectAddress(effect.src, "mapped");
        }
        if (address) return address;
        if (
          !(effect.src instanceof RegisterExpression) ||
          effect.src.register.size !== dst.size
        ) return;
        reg = effect.src.register.name;
      }
    }
  }

  private recoverSnapshotArgs(
    callInst: IRInstruction,
    callIdx: number,
    argRegNames: string[],
    paramTypes?: (string | undefined)[],
  ): RecoveredArgs {
    const snapshot = snapshotBefore(this.ctx.argSnapshots, callInst);
    if (!snapshot) return this.emptyRecovery();

    const recovered = this.ctx.callArgRecovery.usesStackArguments(callInst)
      ? this.recoverSnapshotStackArgs(snapshot)
      : this.recoverSnapshotRegisterArgs(
        snapshot,
        argRegNames,
        callIdx,
        paramTypes,
      );

    if (recovered.args.length > 0) {
      this.log.debug(
        `recoverCallArgs: snapshot args=${
          recovered.args.map((a) => a.toString()).join(
            ",",
          )
        }`,
      );
    }
    return recovered;
  }

  private recoverSnapshotRegisterArgs(
    snapshot: CallSiteSnapshot,
    argRegNames: string[],
    callIdx: number,
    paramTypes?: (string | undefined)[],
  ): RecoveredArgs {
    const args: ExprNode[] = [];

    for (let i = 0; i < argRegNames.length; i++) {
      const reg = argRegNames[i];
      const local = this.stackArgument(callIdx, reg);
      if (local) {
        args.push(local);
        continue;
      }
      const expr = this.arch.registerValue(snapshot.regs, reg);
      if (!expr) break;
      // A copy of a still-live load is the argument, not another memory access.
      if (expr instanceof MemoryExpression) {
        if (
          this.ctx.callArgRecovery.testedLoad(
            this.ctx.currentInsts,
            callIdx,
            reg,
          )
        ) {
          args.push(
            this.ctx.exprMapper.mapOperand(
              new IRRegister(reg, this.arch.registerBitWidth(reg)),
            ),
          );
          continue;
        }
        const copy = this.previousRegisterDefinition(reg, callIdx)?.src;
        if (
          copy instanceof RegisterExpression && !copy.register.entry &&
          copy.register.size ===
            this.arch.registerBitWidth(reg) &&
          this.arch.registerValue(snapshot.regs, copy.register.name) === expr
        ) {
          args.push(this.ctx.exprMapper.mapOperand(copy.register));
          continue;
        }
      }
      const chased = this.chaseSnapshotValue(snapshot, expr);
      // A frozen value that spells a register a call or merge had already
      // killed (`x21 = x0` right after `bl`, then `x1 = x21`) names a value
      // the snapshot does not know. That register may have been rewritten
      // since, so spelling it at the call would be stale; leave the rest to
      // the instruction scan, which follows the copies and the producing
      // call.
      if (
        readsStaleValue(
          chased,
          this.ctx.currentInsts,
          callIdx,
          this.arch,
        )
      ) break;

      const suppressString = paramTypes !== undefined &&
        !this.ctx.callArgRecovery.wantsStringLiteral(
          paramTypes,
          i,
          this.ctx.currentInsts[callIdx],
        );
      const mapped = this.mapArgExpr(chased, suppressString);
      if (mapped === undefined) break;
      args.push(mapped);
    }

    return args.length > 0
      ? { args, confidence: "high", provenance: ["reaching-def-register"] }
      : this.emptyRecovery();
  }

  /**
   * Follow register-to-register copy chains through the snapshot until a
   * constant definition is reached (e.g. x0 <- x19 <- &"fmt"). Returns the
   * original expression when the chain does not end in a constant, so plain
   * register copies keep their register spelling.
   */
  private chaseSnapshotValue(
    snapshot: CallSiteSnapshot,
    expr: IRExpression,
  ): IRExpression {
    const visited = new Set<string>();
    let current: IRExpression = expr;

    while (current instanceof RegisterExpression) {
      // A frozen read belongs to an earlier instruction (or function
      // entry). The current definition may be a later clobber, e.g.
      // clearing EAX after copying the previous result to an argument.
      if (current.register.entry || current.register.readAt !== undefined) {
        break;
      }
      const name = current.register.name;
      if (visited.has(name)) break;
      visited.add(name);

      const next = this.arch.registerValue(snapshot.regs, name);
      if (!next) break;
      current = next;
    }

    return current instanceof ConstantExpression ? current : expr;
  }

  private recoverSnapshotStackArgs(
    snapshot: CallSiteSnapshot,
  ): RecoveredArgs {
    const args: ExprNode[] = [];
    const arch = this.arch;
    const slotSize = arch.stackSlotSize();
    const stores = snapshotWords(
      snapshot,
      (base) => arch.isStackPointer(base),
      slotSize * 8,
    );
    for (let slot = 0;; slot += slotSize) {
      const store = stores.get(slot);
      if (!store) break;
      const mapped = this.ctx.exprMapper.mapExpr(store);
      if (mapped === undefined) break;
      args.push(mapped);
    }

    return args.length > 0
      ? { args, confidence: "high", provenance: ["reaching-def-stack"] }
      : this.emptyRecovery();
  }

  private completePrintfArgs(callIdx: number, recovered: RecoveredArgs): void {
    const args = recovered.args;
    if (args.length !== 1 || args[0] instanceof CallExpr) return;
    if (this.appendVarargSpills(callIdx, recovered)) return;

    const secondArg = this.recoverSecondArgFromLocals(callIdx);
    if (secondArg) {
      args.push(secondArg.arg);
      recovered.provenance.push("local-store");
      if (secondArg.consumedAddr !== undefined) {
        recovered.consumedAddrs = [
          ...(recovered.consumedAddrs || []),
          secondArg.consumedAddr,
        ];
      }
    }
  }

  private appendSpill(recovered: RecoveredArgs, spill: VarargSpill): void {
    recovered.args.push(spill.arg);
    if (!recovered.provenance.includes("stack-stores")) {
      recovered.provenance.push("stack-stores");
    }
    const addr = spill.consumedAddr;
    if (addr !== undefined && !recovered.consumedAddrs?.includes(addr)) {
      (recovered.consumedAddrs ??= []).push(addr);
    }
  }

  private appendVarargSpills(
    callIdx: number,
    recovered: RecoveredArgs,
  ): boolean {
    const found = this.varargSpills(callIdx);
    const stride = this.arch.stackSlotSize();
    for (let offset = 0;; offset += stride) {
      const spill = found.get(offset);
      if (!spill) return offset !== 0;
      this.appendSpill(recovered, spill);
    }
  }

  /** Keep candidate outgoing stores in the call's block. Only the ABI
   * and the format can tell us where to start consuming them. */
  private varargSpills(
    callIdx: number,
    widths?: ReadonlyMap<number, number>,
  ): Map<number, VarargSpill> {
    const found = new Map<number, VarargSpill>();
    const recovery = this.ctx.callArgRecovery;
    const slots = new OutgoingStackSlots(
      this.arch,
      recovery.retainedStackEffects,
    );
    const block = this.ctx.instructionBlocks?.get(
      this.ctx.currentInsts[callIdx]?.addr,
    );
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const inst = this.ctx.currentInsts[j];
      if (!inst) break;
      if (
        this.ctx.instructionBlocks &&
        this.ctx.instructionBlocks.get(inst.addr) !== block
      ) break;
      const effects = slots.effects(inst);
      if (!effects) break;
      for (let i = effects.length - 1; i >= 0; i--) {
        const e = effects[i];
        if (!(e instanceof AssignExpression)) continue;
        const mr = storeReference(inst, e);
        if (!mr?.base) continue;
        const base = this.stackPointerSource(mr.base, j);
        if (!base || !slots.accept(inst, mr, base, widths?.get(mr.offset))) {
          continue;
        }
        const offset = mr.offset;
        if (found.has(offset)) continue;
        // Frame registers are never arguments: a store of fp/lr/sp is a
        // callee-save (e.g. prologue "stp fp, lr, [sp, 0x20]"), not a spill.
        if (this.isFrameRegisterValue(e.src)) continue;
        // Likewise a register that is later reloaded from the same slot is
        // being saved (callee-save pair), not passed as an argument.
        if (this.isCalleeSavePair(j, mr, e.src)) continue;
        let arg = this.varargSpillValue(inst, mr, e.src);
        // A temporary may supply several different outgoing slots. Its
        // spelling at the call only describes the last value.
        if (
          this.ctx.callArgRecovery.recompile && arg instanceof VarRefExpr &&
          e.src instanceof RegisterExpression &&
          this.arch.sameRegister(
            arg.name,
            e.src.register.name,
          ) &&
          (this.previousRegisterDefinition(arg.name, callIdx)?.idx ?? -1) > j &&
          this.previousRegisterDefinition(arg.name, j)
        ) {
          const copy = this.copiedStackLocal(arg.name, j, callIdx);
          const local = this.ctx.localVarMap.getMemoryRef(mr);
          if (copy) {
            arg = copy;
          } else if (offset > 0 && local && /^\w+$/.test(local)) {
            found.set(offset, {
              arg: new VarRefExpr([inst.addr, inst.endAddr], local),
            });
            continue;
          }
        }
        if (arg !== undefined) {
          found.set(offset, { arg, consumedAddr: inst.addr });
        }
      }
    }

    return found;
  }

  /** Follow copies at the spill, before the register is reused for another argument. */
  private copiedStackLocal(
    reg: string,
    before: number,
    call: number,
  ): VarRefExpr | undefined {
    const { currentInsts, instructionBlocks, localVarMap } = this.ctx;
    const block = instructionBlocks?.get(currentInsts[call].addr);
    for (let depth = 0; depth < 4; depth++) {
      const def = this.previousRegisterDefinition(reg, before);
      if (
        !def || instructionBlocks?.get(currentInsts[def.idx].addr) !== block
      ) return;
      if (def.src instanceof RegisterExpression) {
        reg = def.src.register.name;
        before = def.idx;
        continue;
      }
      if (!(def.src instanceof MemoryExpression)) return;
      const name = localVarMap.getMemoryRef(def.src.memref);
      if (!name) return;
      for (let i = def.idx + 1; i < call; i++) {
        const store = stackStoreSlotFromInstruction(
          currentInsts[i],
          this.arch,
        );
        if (store && localVarMap.getSlot(store) === name) return;
      }
      return new VarRefExpr([
        currentInsts[def.idx].addr,
        currentInsts[def.idx].endAddr,
      ], name);
    }
  }

  private recoverCountedVarargs(
    call: IRInstruction,
    idx: number,
  ): RecoveredArgs | undefined {
    const { r2, currentInsts } = this.ctx;
    const target = call.callTargetAddr;
    const summary = call.callSummary;
    const previous = currentInsts[idx - 1];
    if (
      !r2 || target === undefined || !summary || summary.address !== target ||
      summary.variadic || summary.attributes.library || summary.doesNotReturn ||
      call.conditionalCall || !previous ||
      !(storeFromOperands(previous) || instructionExprs(previous).some(
        (e) => e instanceof AssignExpression && memoryReference(e.dst),
      )) ||
      !/^(?:c|cpp|c\+\+|cxx)$/i.test(
        this.ctx.sourceLanguage || GlobalConfig.getString("lang") || "C",
      ) ||
      !this.variadicOnStack(call)
    ) return;
    const info = r2.getFunctionAt?.(target);
    if (!info || info.addr !== target || info.size <= 0 || info.size > 128) {
      return;
    }
    const recovered: RecoveredArgs = {
      args: [],
      confidence: "medium",
      provenance: [],
    };
    this.appendVarargSpills(idx, recovered);
    if (
      recovered.args.length < 2 ||
      !recovered.consumedAddrs?.includes(previous.addr)
    ) return;
    const prototype = r2.getFunctionType?.(summary.name);
    if (prototype && !prototype.reflowInferredSignature) return;
    try {
      const count = countedStackVarargs(
        r2.getFunctionCFG(target),
        this.arch.stackSlotSize(),
      );
      if (count !== recovered.args.length) return;
      recovered.args.unshift(new ConstExpr([call.addr, call.endAddr], count));
      return recovered;
    } catch (error) {
      this.log.debug("Cannot check variadic loop: " + error);
    }
  }

  private stackPointerSource(
    register: IRRegister,
    beforeIdx: number,
  ): IRRegister | undefined {
    // Each copy moves strictly backwards, even when a register is reused.
    while (!this.arch.isStackPointer(register.name)) {
      const def = this.previousRegisterDefinition(
        register.name,
        beforeIdx,
        true,
      );
      if (
        !(def?.src instanceof RegisterExpression) ||
        def.src.register.size !== register.size
      ) return;
      register = def.src.register;
      beforeIdx = def.idx;
    }
    return register;
  }

  /**
   * True when the register stored at [base+offset] is loaded back from the
   * same slot later in the function: that is a callee-save/restore pair,
   * never an outgoing argument.
   */
  private isCalleeSavePair(
    storeIdx: number,
    memref: IRMemoryRef,
    src: IRExpression,
  ): boolean {
    if (!(src instanceof RegisterExpression)) return false;
    const arch = this.arch;
    const regName = src.register.name;
    const baseName = memref.base?.name;

    for (let j = storeIdx + 1; j < this.ctx.currentInsts.length; j++) {
      for (const e of instructionExprs(this.ctx.currentInsts[j])) {
        if (!(e instanceof AssignExpression)) continue;
        const dst = e.dst;
        if (!(dst instanceof RegisterExpression)) continue;
        if (!arch.sameRegister(dst.register.name, regName)) continue;
        const mr = memoryReference(e.src);
        if (!mr || !hasFixedBaseOffset(mr)) continue;
        if (
          arch.sameRegister(mr.base?.name, baseName) &&
          mr.offset === memref.offset
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** True when the stored value is a frame register (SP/FP/LR/PC role). */
  private isFrameRegisterValue(src: IRExpression): boolean {
    if (!(src instanceof RegisterExpression)) return false;
    const arch = this.arch;
    const name = src.register.name;
    return arch.isStackBase(name) || arch.isLinkRegister(name) ||
      arch.isProgramCounter(name);
  }

  private varargSpillValue(
    store: IRInstruction,
    memref: IRMemoryRef,
    src: IRExpression,
  ): ExprNode | undefined {
    const slot = stackSlotFromMemoryRef(
      memref,
      this.arch,
    );
    const name = slot ? this.ctx.localVarMap.getSlot(slot) : undefined;
    if (name && this.ctx.consumedInstAddrs?.has(store.addr)) {
      return new VarRefExpr([0, 0], name);
    }
    if (
      src instanceof RegisterExpression || src instanceof ConstantExpression
    ) {
      const resolved = this.resolveStoredValue(store, src);
      if (resolved !== undefined) return resolved;
    }
    if (
      name && src instanceof RegisterExpression &&
      this.storedRegisterIsCopy(store, src)
    ) {
      return new VarRefExpr([0, 0], name);
    }
    if (
      src instanceof RegisterExpression || src instanceof ConstantExpression
    ) {
      return this.ctx.exprMapper.mapExpr(src);
    }
    return name ? new VarRefExpr([0, 0], name) : undefined;
  }

  private isCallSiteCandidate(inst: IRInstruction): boolean {
    if (inst.opcode === IROpcode.Call || inst.isCall()) return true;
    return inst.opcode === IROpcode.Jmp &&
      (inst.tailCall === true ||
        this.looksLikeFunctionName(this.callTargetName(inst)));
  }

  private callTargetName(inst: IRInstruction): string | undefined {
    const operand = inst.displayOperands?.[0] ?? inst.operands[0];
    const name = inst.callTarget || operand?.toString();
    if (!name) return;
    // A cached target can still be the unnamed stub recorded by IR building.
    const stub = /^(?:fcn|func)\.([0-9a-fA-F]+)$/.exec(name);
    if (stub) {
      const addr = inst.callTargetAddr;
      const target = this.ctx.r2?.resolveStubTarget?.(
        addr !== undefined && Number.isFinite(addr)
          ? addr
          : parseInt(stub[1], 16),
      );
      if (target) inst.callTarget = target;
      return target || name;
    }
    if (inst.callTarget) return name;
    if (
      this.arch.isRegister(name) &&
      !this.indirectTargetProbes.has(inst)
    ) {
      this.indirectTargetProbes.add(inst);
      const target = new JNICallResolver({
        currentInsts: this.ctx.currentInsts,
        callArgRecovery: this.ctx.callArgRecovery,
        currentFunctionName: this.ctx.currentFunctionName,
        currentFunctionParams: this.ctx.currentFunctionParams,
      }).resolve(inst) ?? this.resolveIndirectObjectiveCTarget(inst, name);
      if (target) {
        inst.callTarget = target;
        return target;
      }
    }
    return name;
  }

  /**
   * Follow a register through local loads/stores far enough to recognize an
   * Objective-C runtime GOT entry. Keep this intentionally narrow: generic
   * indirect-call recovery needs stronger data-flow facts than this local
   * backward walk can provide.
   */
  private resolveIndirectObjectiveCTarget(
    callInst: IRInstruction,
    register: string,
  ): string | undefined {
    if (!this.ctx.r2?.getNameAt) return undefined;
    const callIdx = this.writes?.position(callInst) ??
      this.ctx.currentInsts.indexOf(callInst);
    if (callIdx < 0) return undefined;
    // Each copy or spill steps strictly backwards. Once we reach the
    // dispatch slot, only register copies of a constant base are valid.
    let def = this.previousRegisterDefinition(register, callIdx);
    let offset: number | undefined;
    while (def) {
      const { src, idx } = def;
      if (src instanceof ConstantExpression) {
        const address = this.safeAddress(src.constant.value);
        if (address !== undefined) {
          return this.objectiveCTargetAt(address + (offset ?? 0));
        }
        return;
      }
      if (src instanceof RegisterExpression) {
        def = this.previousRegisterDefinition(src.register.name, idx);
        continue;
      }
      if (offset !== undefined || !(src instanceof MemoryExpression)) return;
      const ref = src.memref;
      if (stackSlotFromMemoryRef(ref, this.arch)) {
        def = this.previousStackStore(ref, idx);
      } else {
        if (!ref.base || ref.index) return;
        offset = ref.offset;
        def = this.previousRegisterDefinition(ref.base.name, idx);
      }
    }
  }

  private previousRegisterDefinition(
    register: string,
    beforeIdx: number,
    stopAtStackWrite = false,
  ) {
    if (this.writes && !stopAtStackWrite) {
      return this.writes.definition(register, beforeIdx);
    }
    return registerDefinitionBefore(
      this.ctx.currentInsts,
      beforeIdx,
      register,
      this.arch,
      { stopAtStackWrite, blocks: this.ctx.instructionBlocks },
    );
  }

  private previousStackStore(wanted: IRMemoryRef, beforeIdx: number) {
    const arch = this.arch;
    const insts = this.ctx.currentInsts;
    const local = localRegion(insts, beforeIdx, this.ctx.instructionBlocks);
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = insts[idx];
      if (!local(inst) || inst.isCall()) return;
      const effects = instructionExprs(inst);
      for (let i = effects.length - 1; i >= 0; i--) {
        const effect = effects[i];
        if (effect instanceof ConditionalEffectExpression) return;
        if (!(effect instanceof AssignExpression)) continue;
        if (
          effect.dst instanceof RegisterExpression &&
          arch.sameRegister(effect.dst.register.name, wanted.base?.name)
        ) return;
        const written = memoryReference(effect.dst);
        if (!written || !mayAlias(wanted, written, arch)) continue;
        // Abbreviated pointer copies can omit both memory widths.
        const pointerCopy = wanted.size === undefined &&
          written.size === undefined &&
          sameMemoryAddress(wanted, written) &&
          effect.src instanceof RegisterExpression &&
          effect.src.register.size === arch.stackSlotSize() * 8;
        if (pointerCopy || sameStorage(wanted, written, arch)) {
          return { src: effect.src, idx };
        }
        return;
      }
    }
  }

  private objectiveCTargetAt(addr: number | undefined): string | undefined {
    if (addr === undefined || !Number.isSafeInteger(addr) || addr < 0) {
      return undefined;
    }
    const name = this.ctx.r2?.getNameAt?.(addr);
    return typeof name === "string" && isObjectiveCMessageSend(name)
      ? name
      : undefined;
  }

  private safeAddress(value: number | bigint): number | undefined {
    const address = Number(value);
    return Number.isSafeInteger(address) && address >= 0 ? address : undefined;
  }

  private looksLikeFunctionName(name: string | undefined): boolean {
    return !!name &&
      (isObjectiveCMessageSend(name) ||
        (/^(?:sym\.|dbg\.|fcn\.|sub\.)/.test(name) &&
          !/^sym\.func\.[0-9a-f]+$/i.test(name)));
  }

  private recoverConditionalArg(
    found: Map<string, ExprNode>,
    callIdx: number,
    argRegNames: string[],
    provenance: CallSiteProvenance[],
  ): void {
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const inst = this.ctx.currentInsts[j];
      if (instructionHasStateBarrier(inst)) break;
      const select = recoverSelect(
        this.ctx.currentInsts,
        j,
        this.arch,
        (expr: IRExpression) => this.ctx.exprMapper.mapExpr(expr),
        (op) =>
          this.ctx.exprMapper.mapConditionOperand(
            op,
            this.ctx.currentFunctionParams,
          ),
      );
      if (select && argRegNames.includes(select.dst)) {
        if (!this.ctx.callArgRecovery.getFoundRegister(found, select.dst)) {
          // A saved predicate can outlive the registers holding either arm.
          // Keep the selected value at its definition in that case.
          found.set(
            select.dst,
            inst.sourceCondition
              ? new VarRefExpr([inst.addr, inst.endAddr], select.dst)
              : select.expr,
          );
          provenance.push("conditional-move");
        }
        break;
      }
    }
  }

  // A format literal replaces x0 after a result or reloaded local has been
  // saved to the outgoing stack. Resolve the read before the overwrite.
  private resolveSpilledResult(idx: number, recovered: RecoveredArgs): void {
    const consumed = new Set(recovered.consumedAddrs);
    if (!consumed.size) return;
    const insts = this.ctx.currentInsts;
    for (let j = idx - 1; j >= Math.max(1, idx - 20); j--) {
      const inst = insts[j];
      const effect = inst.expr;
      if (
        !(effect instanceof AssignExpression) ||
        instructionExprs(inst).length !== 1 || instructionHasStateBarrier(inst)
      ) return;
      if (
        effect.dst instanceof RegisterExpression &&
        effect.src instanceof ConstantExpression
      ) continue;
      if (
        !consumed.has(inst.addr) || !(effect.dst instanceof MemoryExpression) ||
        !(effect.src instanceof RegisterExpression)
      ) return;
      const name = effect.src.register.name;
      const next = insts[j + 1].expr;
      if (
        !(next instanceof AssignExpression) ||
        !(next.dst instanceof RegisterExpression) ||
        !this.arch.sameRegister(next.dst.register.name, name)
      ) return;
      const matches = recovered.args.filter((arg) =>
        arg instanceof VarRefExpr &&
        this.arch.sameRegister(arg.name, name)
      );
      if (matches.length !== 1) return;
      const slot = recovered.args.indexOf(matches[0]);
      const previous = insts[j - 1];
      if (!previous.isCall()) {
        const load = previous.expr;
        if (
          this.ctx.instructionBlocks?.get(previous.addr) !==
            this.ctx.instructionBlocks?.get(inst.addr) ||
          instructionHasStateBarrier(previous) ||
          instructionExprs(previous).length !== 1 ||
          !(load instanceof AssignExpression) ||
          !(load.dst instanceof RegisterExpression) ||
          load.dst.register.name !== name ||
          !(load.src instanceof MemoryExpression) ||
          load.src.integer?.bits !== effect.dst.integer?.bits
        ) return;
        const local = this.ctx.localVarMap.getMemoryRef(load.src.memref);
        if (local) {
          recovered.args[slot] = new VarRefExpr([
            previous.addr,
            previous.endAddr,
          ], local);
        }
        return;
      }
      this.resolveReturnRegisterArgReads(matches, j, consumed);
      recovered.args[slot] = matches[0];
      recovered.consumedAddrs = [...consumed];
      return;
    }
  }

  private returnsIn(inst: IRInstruction, register: string): boolean {
    if (
      !inst.canReplayCall() ||
      arcOperandRegister(this.callTargetName(inst) ?? "")
    ) return false;
    const storage = inst.callStorage?.returnRegister;
    return storage
      ? this.arch.sameRegister(storage, register)
      : this.arch.isPrimaryReturnRegister(register);
  }

  private callResult(producer: IRInstruction): CallExpr {
    // Standalone argument recovery can run without a preceding analysis.
    return this.facts?.get(producer.addr)?.returnValue ?? new CallExpr(
      [producer.addr, producer.endAddr],
      this.callTargetName(producer) ?? "<unknown>",
      [],
    );
  }

  private resolveReturnRegisterArgReads(
    args: ExprNode[],
    callIdx: number,
    consumedAddrs?: Set<number>,
  ): void {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (!(arg instanceof VarRefExpr)) continue;
      // Only the PRIMARY result register (x0/w0) reads a scalar call result.
      // r2's AArch64 profile also tags x1..x3 as return registers (multi-
      // register struct returns), so a spurious x3 leftover arg must not be
      // mistaken for a call result — doing so consumes (deletes) the preceding
      // call, e.g. dropping `snprintf(...)` before a `puts(buf)`.
      if (!this.arch.isRegister(arg.name)) continue;
      const prevCall = this.findPreviousCallResult(
        callIdx,
        arg.name,
        consumedAddrs,
      );
      if (!prevCall || prevCall.shared) continue;
      // A repeated argument reads one materialized result, even if both
      // slots are copies that the intervening-read check can skip.
      if (
        args.some((other, i) =>
          i !== index && other instanceof VarRefExpr &&
          this.arch.sameRegister(other.name, arg.name)
        )
      ) {
        const fact = this.facts?.get(prevCall.producer.addr);
        if (fact) fact.materializeResult = arg.name;
        continue;
      }
      args[index] = this.callResult(prevCall.producer);
      consumedAddrs?.add(prevCall.producer.addr);
    }
  }

  private recoverCallResultArgument(
    found: Map<string, ExprNode>,
    callIdx: number,
    argRegNames: string[],
    provenance: CallSiteProvenance[],
    consumedAddrs?: Set<number>,
  ): void {
    // An argument spelled as a register that merely copied the previous
    // call's result (`swap = eax` in an `xchg` right after the call) is
    // that result too.
    for (const [reg, expr] of found) {
      if (!(expr instanceof VarRefExpr)) continue;
      const copied = this.callResultCopiedTo(expr.name, callIdx);
      this.log.debug(
        `call-result copy for ${reg}=${expr.name}: ${
          copied ? "0x" + copied.addr.toString(16) : "none"
        }`,
      );
      if (!copied) continue;
      found.set(reg, this.callResult(copied));
      provenance.push("call-result");
      consumedAddrs?.add(copied.addr);
    }

    const consumer = this.ctx.currentInsts[callIdx];
    // A windowed call leaving its result in an outgoing register does not
    // prove that the next call consumes it. A typed prototype or an explicit
    // copy/read supplies that evidence; an afcfj arity guess does not.
    if (consumer.callStorage?.requiresPrototypeForForwarding) {
      const prototype = this.ctx.r2?.getFunctionType?.(
        this.callTargetName(consumer) ?? "",
      );
      if (
        !prototype || prototype.reflowInferredSignature ||
        !Array.isArray(prototype.args) || !prototype.args.length
      ) return;
    }
    const retReg = consumer.callStorage?.returnRegister ??
      argRegNames.find((reg) => this.arch.isReturnRegister(reg));
    if (!retReg) return;

    const result = this.findPreviousCallResult(callIdx, retReg);
    if (!result) return;
    const prevCall = result.producer;
    if (
      result.shared ||
      [...found.values()].some((arg) =>
        arg instanceof VarRefExpr &&
        this.arch.sameRegister(arg.name, retReg)
      )
    ) {
      // Other readers share the result: it stays a statement of its own and
      // this call reads the register it defined, never an older value.
      found.set(
        retReg,
        new VarRefExpr([consumer.addr, consumer.endAddr], retReg),
      );
      return;
    }

    found.set(retReg, this.callResult(prevCall));
    provenance.push("call-result");
    consumedAddrs?.add(prevCall.addr);
  }

  /**
   * The call whose result register was copied into `register` by the very
   * next instruction, when nothing rewrote `register` since.
   */
  private callResultCopiedTo(
    register: string,
    callIdx: number,
  ): IRInstruction | undefined {
    if (
      this.ctx.currentInsts[callIdx].conditionalCall ||
      !this.arch.isRegister(register)
    ) return;
    const copy = this.previousRegisterDefinition(register, callIdx);
    if (
      !copy || callIdx - copy.idx > 20 ||
      !(copy.src instanceof RegisterExpression)
    ) return;
    const { currentInsts, instructionBlocks } = this.ctx;
    const previous = currentInsts[copy.idx - 1];
    const source = copy.src.register.name;
    if (
      !previous?.isCall() ||
      instructionBlocks?.get(previous.addr) !==
        instructionBlocks?.get(currentInsts[callIdx].addr) ||
      !this.returnsIn(previous, source) ||
      this.callInputsChanged(copy.idx - 1, callIdx) ||
      this.readsBetween([register, source], copy.idx + 1, callIdx)
    ) return;
    return previous;
  }

  /**
   * Whether an instruction in [start, end) reads one of `registers`. A plain
   * copy into a caller-saved argument register that nothing else reads before
   * `end` only feeds the call at `end`, so it does not count; neither does
   * a push of the value as an outgoing stack argument.
   */
  private readsBetween(
    registers: readonly string[],
    start: number,
    end: number,
  ): boolean {
    const views = registers.map((name) => this.arch.registerViews(name));
    const matches = (register?: IRRegister) =>
      !!register && views.some((view) => view.has(register.name));
    for (let index = start; index < end; index++) {
      const copy = this.ctx.currentInsts[index].expr;
      if (
        copy instanceof AssignExpression &&
        copy.dst instanceof RegisterExpression &&
        copy.src instanceof RegisterExpression &&
        instructionExprs(this.ctx.currentInsts[index]).length === 1 &&
        matches(copy.src.register) && !matches(copy.dst.register) &&
        this.arch.argumentIndex(copy.dst.register.name) >= 0 &&
        !this.arch.isPreservedByCall(
          this.ctx.currentInsts[end],
          copy.dst.register.name,
        ) &&
        !this.readsBetween([copy.dst.register.name], index + 1, end)
      ) continue;
      if (this.isArgumentPush(this.ctx.currentInsts[index], matches)) continue;
      for (const effect of instructionExprs(this.ctx.currentInsts[index])) {
        if (someRegisterRead(effect, matches)) return true;
      }
    }
    return false;
  }

  /**
   * An argument push of `reg`: the instruction moves the stack pointer and
   * only stores registers through it (x86 `push reg`; arm64 pre-index
   * `str reg, [sp, -8]!` / `stp a, b, [sp, -16]!`, the Dart call
   * convention on x15). The pushed value feeds the following call.
   */
  private isArgumentPush(
    inst: IRInstruction,
    matches: (register?: IRRegister) => boolean,
  ): boolean {
    const arch = this.arch;
    const effects = instructionExprs(inst);
    const temps = new Set<string>();
    let movesStack = false;
    let pushes = false;
    for (const effect of effects) {
      if (!(effect instanceof AssignExpression)) return false;
      const { dst, src } = effect;
      if (dst instanceof RegisterExpression) {
        const name = dst.register.name;
        // A register computed as `sp ± c` inside the push is its address
        // temporary (ESIL's `DUP,tmp,=` for pre-index stores).
        const spRelative = (src instanceof RegisterExpression &&
          arch.isStackPointer(src.register.name)) ||
          (src instanceof BinaryOpExpression &&
            src.left instanceof RegisterExpression &&
            arch.isStackPointer(src.left.register.name) &&
            src.right instanceof ConstantExpression);
        if (arch.isStackPointer(name)) movesStack = true;
        else if (spRelative) temps.add(name);
        else return false;
        if (someRegisterRead(src, matches)) return false;
        continue;
      }
      if (!(dst instanceof MemoryExpression)) return false;
      if (!hasFixedBaseOffset(dst.memref)) return false;
      const base = dst.memref.base.name;
      if (!arch.isStackPointer(base) && !temps.has(base)) {
        return false;
      }
      if (!(src instanceof RegisterExpression)) return false;
      if (matches(src.register)) pushes = true;
    }
    return movesStack && pushes;
  }

  // Moving the producer into a later call re-evaluates its inputs there.
  // A saved copy of the result does not preserve the producer's arguments.
  private callInputsChanged(
    from: number,
    until: number,
    outgoing?: ReadonlySet<number>,
  ): boolean {
    const insts = this.ctx.currentInsts;
    const value = this.facts?.get(insts[from].addr)?.returnValue;
    const reads = machineReads(value, this.arch).filter((name) =>
      this.arch.isRegister(name)
    );
    // A contiguous sequence of consumed pushes is part of the call itself.
    // Still check for changes to register inputs, including the stack pointer.
    const pushes = outgoing?.size &&
      insts.slice(from + 1, until).every((inst) =>
        inst.mnemonic === "push" && outgoing.has(inst.addr) &&
        !inst.unlifted?.length && !instructionHasStateBarrier(inst)
      );
    return inputsChanged(
      insts,
      this.arch,
      from + 1,
      until,
      reads,
      !pushes,
      true,
    );
  }

  /** A shared result may still be read as a register. Only move the
   * call itself into a single consumer that runs unconditionally. */
  private findPreviousCallResult(
    callIdx: number,
    retReg: string,
    outgoing?: ReadonlySet<number>,
  ): { producer: IRInstruction; shared: boolean } | undefined {
    const call = this.ctx.currentInsts[callIdx];
    const j = (this.writes ?? this.createIndex()).call(retReg, callIdx);
    if (j < 0) return;
    const producer = this.ctx.currentInsts[j];
    if (!this.returnsIn(producer, retReg)) return;
    const changed = this.callInputsChanged(j, callIdx, outgoing);
    if (changed) {
      // The argument will read the register directly. Bind it at the
      // producer before cleanup removes the intervening instructions.
      const fact = this.facts?.get(producer.addr);
      if (fact) fact.materializeResult = retReg;
    }
    return {
      producer,
      shared: !!call.conditionalCall || changed ||
        this.readsBetween([retReg], j + 1, callIdx),
    };
  }

  private recoverSecondArgFromLocals(
    callIdx: number,
  ): { arg: ExprNode; consumedAddr?: number } | undefined {
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const prev = this.ctx.currentInsts[j];
      if (
        instructionHasStateBarrier(prev) ||
        this.ctx.callArgRecovery.retainedStackEffects.has(prev.addr)
      ) break;
      if (
        hasDynamicStackStore(
          prev,
          (base) => !!this.stackPointerSource(base, j),
        )
      ) break;
      if (!(prev.expr instanceof AssignExpression)) continue;

      const slot = stackStoreSlotFromInstruction(
        prev,
        this.arch,
      );
      if (!slot) continue;

      // When the store was already materialized as a named variable
      // definition (e.g. a ternary initializer decl), reference the variable.
      const name = this.ctx.localVarMap.getSlot(slot);
      if (name && this.ctx.consumedInstAddrs?.has(prev.addr)) {
        return { arg: new VarRefExpr([0, 0], name) };
      }

      // Otherwise prefer the stored value itself (variadic args travel
      // through stack slots), so the spill store can be folded away as
      // consumed. Resolve the value through the reaching-defs snapshot when
      // that yields a named local or constant instead of a raw register.
      const src = prev.expr.src;
      if (
        src instanceof RegisterExpression || src instanceof ConstantExpression
      ) {
        const resolved = this.resolveStoredValue(prev, src);
        if (resolved !== undefined) {
          return { arg: resolved, consumedAddr: prev.addr };
        }
      }

      // A stored register that is merely a scratch copy of some other value
      // has no meaningful name of its own; reference the slot instead. When
      // the register is the canonical home of a live value (no simpler
      // reaching definition), its spelling is the honest rendering.
      if (
        name && src instanceof RegisterExpression &&
        this.storedRegisterIsCopy(prev, src)
      ) {
        return { arg: new VarRefExpr([0, 0], name) };
      }

      if (
        src instanceof RegisterExpression || src instanceof ConstantExpression
      ) {
        const mapped = this.ctx.exprMapper.mapExpr(src);
        if (mapped !== undefined) {
          return { arg: mapped, consumedAddr: prev.addr };
        }
      }

      if (name) return { arg: new VarRefExpr([0, 0], name) };
    }

    return undefined;
  }

  private resolveStoredValue(
    store: IRInstruction,
    src: IRExpression,
  ): ExprNode | undefined {
    if (!(src instanceof RegisterExpression)) return undefined;

    const snapshot = snapshotBefore(this.ctx.argSnapshots, store);
    if (!snapshot) return undefined;

    const value = this.arch.registerValue(
      snapshot.regs,
      src.register.name,
    );
    if (!value || value instanceof RegisterExpression) return undefined;

    const mapped = this.ctx.exprMapper.mapExpr(value);
    if (mapped instanceof VarRefExpr || mapped instanceof ConstExpr) {
      return mapped;
    }
    return undefined;
  }

  private storedRegisterIsCopy(
    store: IRInstruction,
    src: RegisterExpression,
  ): boolean {
    const snapshot = snapshotBefore(this.ctx.argSnapshots, store);
    if (!snapshot) return false;
    const value = this.arch.registerValue(
      snapshot.regs,
      src.register.name,
    );
    return value instanceof RegisterExpression;
  }

  private emptyRecovery(): RecoveredArgs {
    return { args: [], confidence: "low", provenance: [] };
  }

  private confidenceForProvenance(
    args: ExprNode[],
    provenance: CallSiteProvenance[],
  ): CallSiteConfidence {
    if (!args.length) return "low";
    if (
      provenance.includes("reaching-def-register") ||
      provenance.includes("reaching-def-stack")
    ) {
      return "high";
    }
    if (
      provenance.includes("conditional-move") ||
      provenance.includes("stack-stores") ||
      provenance.includes("register-defs") ||
      provenance.includes("call-result")
    ) {
      return "medium";
    }
    return "low";
  }
}
