import { recoverSolanaRustCall } from "../semantics/Solana.ts";
// src/analysis/CallSiteAnalyzer.ts
// Recovers typed callsite facts before high-level AST instruction mapping.

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import { arcOperandRegister } from "../semantics/RuntimeSymbol.ts";
import { recoverSwiftCallable } from "../semantics/SwiftCallable.ts";
import { recoverRustPrint } from "../semantics/RustFormatting.ts";
import { recoverNativeCallable } from "../semantics/CallableNative.ts";
import { countedStackVarargs } from "../semantics/CountedVarargs.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import type { CallableRecoveryContext } from "./CallableRecovery.ts";
import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  type ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
import {
  type CallSiteConfidence,
  type CallSiteFact,
  type CallSiteProvenance,
} from "../structurer/CallSiteFact.ts";
import { CallArgRecovery } from "../structurer/CallArgRecovery.ts";
import { ControlFlowSynthesizer } from "../structurer/ControlFlowSynthesizer.ts";
import { ExprMapper } from "../structurer/ExprMapper.ts";
import {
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
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  coreFoundationArgumentConstantName,
  coreFoundationCallInfo,
} from "../semantics/CoreFoundation.ts";
import {
  jniArgumentConstantName,
  jniDispatchCallInfo,
} from "../semantics/JNI.ts";
import { JNICallResolver } from "./JNICallResolver.ts";
import { printfFormatIndex } from "../semantics/Printf.ts";
import {
  functionParameterForRegister,
  type LocatedFunctionParameter,
} from "./FunctionParameterStorage.ts";

export interface CallSiteAnalyzerContext {
  sourceLanguage?: string;
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  localVarMap: StackSlotNameMap;
  exprMapper: ExprMapper;
  callArgRecovery: CallArgRecovery;
  cfSynthesizer: ControlFlowSynthesizer;
  argSnapshots?: Map<number, CallSiteSnapshot>;
  currentFunctionName?: string;
  currentFunctionParams?: Array<LocatedFunctionParameter<any>>;
  /** Basic-block identity for each flattened instruction address. */
  instructionBlocks?: ReadonlyMap<number, number>;
  basicBlocks?: ReadonlyMap<number, IRBasicBlock>;
  /** Instruction addrs already materialized elsewhere (e.g. ternary decls). */
  consumedInstAddrs?: ReadonlySet<number>;
}

export interface CallSiteSnapshot {
  regs: Map<string, IRExpression | null>;
  mem: Map<string, IRExpression | null>;
}

interface RecoveredArgs {
  args: ExprNode[];
  confidence: CallSiteConfidence;
  provenance: CallSiteProvenance[];
  consumedAddrs?: number[];
}

export class CallSiteAnalyzer {
  private log = new Logger("CallSiteAnalyzer");
  private indirectTargetProbes = new WeakSet<IRInstruction>();

  constructor(private ctx: CallSiteAnalyzerContext) {}

  analyze(): Map<number, CallSiteFact> {
    const facts = new Map<number, CallSiteFact>();

    for (const inst of this.ctx.currentInsts) {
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
        : this.recoverCallArgs(inst));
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
        const producer = this.ctx.currentInsts.find((candidate) =>
          candidate.addr === addr
        );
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
        targetAddr: Number.isFinite(Number((inst as any).callTargetAddr))
          ? Number((inst as any).callTargetAddr)
          : undefined,
        args: recovered.args,
        confidence: recovered.confidence,
        provenance: recovered.provenance,
        consumedAddrs: recovered.consumedAddrs,
        returnStorage: arc ? undefined : inst.callStorage?.returnRegister,
      };
      if (GlobalConfig.getBoolean("lift.callables") !== false) {
        const callableContext: CallableRecoveryContext = {
          ...this.ctx,
          arch: this.ctx.callArgRecovery.archModel(),
          fact,
          machineArgs: fact.args,
          mapExpr: (expression, at) => {
            this.ctx.exprMapper.updateContext({ currentInstruction: at });
            try {
              return this.ctx.exprMapper.mapExpr(expression);
            } finally {
              this.ctx.exprMapper.updateContext({ currentInstruction: inst });
            }
          },
          mapOperand: (operand, at) => {
            this.ctx.exprMapper.updateContext({ currentInstruction: at });
            try {
              return this.ctx.exprMapper.mapOperand(operand);
            } finally {
              this.ctx.exprMapper.updateContext({ currentInstruction: inst });
            }
          },
        };
        fact.callable = recoverSwiftCallable(callableContext, inst) ??
          recoverNativeCallable(callableContext, inst);
      }
      const cilCall = (inst as any).cilCallExpression;
      fact.returnValue = cilCall instanceof CallExpr ? cilCall : new CallExpr(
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
        : inst.callStorage?.argumentRegisters;
      if (inst.sampledCallee) {
        // This is the actual sampled machine value, not an optional source
        // callable simplification. Display operands may name overwritten
        // registers and must never replace it after a delay slot.
        this.ctx.exprMapper.updateContext({ currentInstruction: inst });
        fact.returnValue.callee = this.ctx.exprMapper.mapExpr(
          inst.sampledCallee,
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
      } else if (
        !fact.callable && !fact.returnValue.callee &&
        /^(?:c|cpp|c\+\+|cxx)$/i.test(this.ctx.sourceLanguage ?? "") &&
        (inst.mnemonic === "blr" || inst.mnemonic === "br") &&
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
      facts.set(inst.addr, fact);
      (inst as any).callSiteFact = fact;
    }

    return facts;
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
      fact: { owner?: string; method: string; vtableOffset: number };
    }
    | undefined {
    const target = this.callTargetName(call);
    const arch = this.ctx.callArgRecovery.archModel();
    if (!target || !arch.isRegister(target)) return undefined;
    const callIndex = this.ctx.currentInsts.indexOf(call);
    if (callIndex < 0) return undefined;

    const slotLoad = this.previousRegisterAssignment(target, callIndex);
    if (!slotLoad) return undefined;
    const slotMemory = slotLoad?.expression.src instanceof MemoryExpression
      ? slotLoad.expression.src.memref
      : undefined;
    const vtableRegister = slotMemory?.base?.name;
    if (
      !slotMemory || slotMemory.index || !vtableRegister ||
      slotMemory.offset < 0
    ) {
      return undefined;
    }
    let offset = slotMemory.offset;
    let vptrLoad = this.previousRegisterAssignment(
      vtableRegister,
      slotLoad.index,
    );
    // GCC can advance the vptr to the selected slot with a separate add.
    const add = vptrLoad?.expression.src;
    if (
      vptrLoad && add instanceof BinaryOpExpression && add.op === "+" &&
      add.left instanceof RegisterExpression &&
      add.left.register.name === vtableRegister &&
      add.right instanceof ConstantExpression
    ) {
      const delta = this.safeAddress(add.right.constant.value);
      if (delta === undefined) return;
      offset += delta;
      vptrLoad = this.previousRegisterAssignment(
        vtableRegister,
        vptrLoad.index,
      );
    }
    const vptrMemory = vptrLoad?.expression.src instanceof MemoryExpression
      ? vptrLoad.expression.src.memref
      : undefined;
    let receiverRegister = vptrMemory?.base?.name;
    if (
      !vptrLoad || !vptrMemory || vptrMemory.index || !receiverRegister ||
      vptrMemory.offset < 0
    ) {
      return undefined;
    }

    // Trace an unoptimized receiver reload back to the spilled parameter.
    const reload = this.previousRegisterAssignment(
      receiverRegister,
      vptrLoad.index,
    );
    if (reload && reload.expression.src instanceof MemoryExpression) {
      const mem = reload.expression.src.memref;
      const slot = !mem.index && stackSlotFromMemoryRef(mem, arch);
      const store = slot && this.previousStackStore(slot, reload.index);
      if (
        !store || !(store.src instanceof RegisterExpression) ||
        this.previousRegisterAssignment(store.src.register.name, store.idx)
      ) return;
      receiverRegister = store.src.register.name;
    }
    const parameter = functionParameterForRegister(
      this.ctx.currentFunctionParams,
      receiverRegister,
      arch,
    );
    if (
      reload && (!parameter || !(args[0] instanceof VarRefExpr) ||
        args[0].name !== parameter.name)
    ) return;
    const parameterType = String(
      (parameter?.type as any)?.name ?? parameter?.type ?? "",
    );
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
        if (this.previousRegisterAssignment(register, callIndex)) break;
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
      arity,
      fact: {
        owner: owner || candidates[0]?.owner,
        method: candidates[0].name,
        vtableOffset: offset,
      },
    };
  }

  private previousRegisterAssignment(
    register: string,
    before: number,
  ): { index: number; expression: AssignExpression } | undefined {
    const arch = this.ctx.callArgRecovery.archModel();
    for (let index = before - 1; index >= 0 && before - index <= 16; index--) {
      const instruction = this.ctx.currentInsts[index];
      if (index !== before - 1 && instruction.isCall()) break;
      for (const expression of instructionExprs(instruction)) {
        if (
          expression instanceof AssignExpression &&
          expression.dst instanceof RegisterExpression &&
          arch.sameRegister(expression.dst.register.name, register)
        ) {
          return { index, expression };
        }
      }
    }
    return undefined;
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

  recoverCallArgs(callInst: IRInstruction): RecoveredArgs {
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
    const cilArgs = (callInst as any).cilCallArgs;
    if (Array.isArray(cilArgs)) {
      return {
        args: [...cilArgs],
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
      const recovered: RecoveredArgs = {
        args: explicitRegisters.map((register: string) =>
          new VarRefExpr(
            [callInst.addr, callInst.endAddr],
            register,
          )
        ),
        confidence: "high",
        provenance: ["instruction-operands"],
      };
      const target = this.callTargetName(callInst);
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
    if (target && this.ctx.callArgRecovery.archModel().isRegister(target)) {
      const ti = argRegNames.findIndex((r) =>
        this.ctx.callArgRecovery.sameRegister(r, target)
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

    const idx = this.ctx.currentInsts.findIndex(
      (i) => i.addr === callInst.addr && i.endAddr === callInst.endAddr,
    );
    if (idx < 0) return this.emptyRecovery();
    if (argRegNames[0] === "x0") {
      const counted = this.recoverCountedVarargs(callInst, idx);
      if (counted) return counted;
    }
    if (
      !messageInfo && this.ctx.callArgRecovery.calleeTakesNoArguments(callInst)
    ) {
      return { args: [], confidence: "high", provenance: ["signature"] };
    }

    const dartArgs = this.recoverDartStackArgs(idx);
    if (dartArgs) return dartArgs;

    if (callInst.objcDispatch) {
      const scanned = this.recoverScannedArgs(callInst, idx, argRegNames);
      if (
        callInst.objcDispatch.superSetup &&
        !callInst.objcDispatch.floatConstants.size
      ) {
        const snapshot = this.recoverSnapshotArgs(callInst, idx, argRegNames);
        if (snapshot.args.length === argRegNames.length) {
          snapshot.args[1] = new ConstExpr(
            [callInst.addr, callInst.endAddr],
            callInst.objcDispatch.selector,
          );
          return snapshot;
        }
      }
      return scanned;
    }
    const snapshotArgs = this.recoverSnapshotArgs(callInst, idx, argRegNames);
    const scannedArgs = this.recoverScannedArgs(callInst, idx, argRegNames);
    // On SysV the format can be a constant in the snapshot while the
    // following argument is a previous call result only the scan resolved.
    if (
      this.ctx.callArgRecovery.recompile &&
      this.ctx.callArgRecovery.archModel().passesVarargsInRegisters() &&
      this.printfFormatIndex(callInst) === 0 &&
      snapshotArgs.args.length === 1 &&
      snapshotArgs.args[0] instanceof ConstExpr &&
      scannedArgs.args[1] instanceof CallExpr
    ) scannedArgs.args[0] = snapshotArgs.args[0];
    const recovered = this.chooseRecoveredArgs(
      callInst,
      snapshotArgs,
      scannedArgs,
    );
    if (
      this.ctx.sourceLanguage === "c" &&
      recovered.args.some((a) => a instanceof BinaryExpr)
    ) {
      const types = this.ctx.callArgRecovery.callableParamTypes(callInst);
      recovered.args.forEach((arg, i) => {
        if (
          arg instanceof BinaryExpr && argRegNames[i] &&
          types?.[i]?.endsWith("*")
        ) {
          recovered.args[i] = this.stackArgument(idx, argRegNames[i], true) ??
            arg;
        }
      });
    }
    // ABIs whose argument registers never alias the return register (win64:
    // rcx/rdx/r8/r9 vs rax) surface a preceding call's result as a bare
    // return-register read after `mov rdx, rax`. Substitute the producing
    // call so the value chain stays visible.
    {
      const consumed = new Set<number>(recovered.consumedAddrs ?? []);
      this.resolveReturnRegisterArgReads(recovered.args, idx, consumed);
      if (consumed.size > 0) recovered.consumedAddrs = [...consumed];
    }
    this.completeCoreFoundationVarargs(callInst, idx, target, recovered);
    // objc_msgSend's C ellipsis describes arbitrary method signatures, not
    // Darwin C varargs: selector arguments still occupy ordinary ABI slots.
    if (callInst.callSummary?.variadicOnStack && !messageInfo) {
      const fixed = this.ctx.callArgRecovery.calleeFixedArity(callInst);
      if (fixed !== undefined && recovered.args.length >= fixed) {
        const spills = this.collectVarargSpills(idx);
        recovered.args = [
          ...recovered.args.slice(0, fixed),
          ...spills.map((spill) => spill.arg),
        ];
        recovered.consumedAddrs = [
          ...new Set([
            ...(recovered.consumedAddrs ?? []),
            ...spills.flatMap((spill) =>
              spill.consumedAddr === undefined ? [] : [spill.consumedAddr]
            ),
          ]),
        ];
        if (spills.length) recovered.provenance.push("stack-stores");
      }
    }
    this.completeVariadicRegisterArgs(callInst, argRegNames, recovered);
    this.resolveSpilledResult(idx, recovered);
    return this.decorateJNIArgs(
      target,
      this.decorateCoreFoundationArgs(target, recovered),
    );
  }

  /**
   * SysV x86-64 passes variadic arguments in registers. When the format
   * string needs more conversions than the recovery spelled (a slot whose
   * snapshot value was stale, or beyond the scan's probe count), name the
   * remaining argument registers: their defining statements stay in the
   * body and carry the values.
   */
  private completeVariadicRegisterArgs(
    callInst: IRInstruction,
    argRegNames: string[],
    recovered: RecoveredArgs,
  ): void {
    if (!this.ctx.callArgRecovery.archModel().passesVarargsInRegisters()) {
      return;
    }
    const fmtIdx = this.printfFormatIndex(callInst);
    if (fmtIdx === undefined) return;
    const fmt = recovered.args[fmtIdx];
    if (!(fmt instanceof ConstExpr) || typeof fmt.value !== "string") return;
    const conversions =
      fmt.value.replace(/%%/g, "").match(/%[^%]*?[a-zA-Z]/g) ?? [];
    // Integer conversions consume the general-purpose argument registers
    // in order; floating ones travel in xmm0-xmm7 (SysV).
    let nextInt = recovered.args.length;
    let nextFloat = 0;
    for (
      const conversion of conversions.slice(recovered.args.length - fmtIdx - 1)
    ) {
      const isFloat = /[fFeEgGaA]$/.test(conversion);
      const reg = isFloat ? `xmm${nextFloat++}` : argRegNames[nextInt++];
      if (!reg || nextFloat > 8) break;
      const mapped = this.mapArgExpr(
        new RegisterExpression(new IRRegister(reg, isFloat ? 128 : 64)),
      );
      if (mapped === undefined) break;
      recovered.args.push(mapped);
    }
  }

  /**
   * Index of the format argument for the printf family, including glibc's
   * fortified variants that carry it one or more slots later
   * (`__printf_chk(flag, fmt, ...)`); undefined for other callees.
   */
  private printfFormatIndex(callInst: IRInstruction): number | undefined {
    const name = (this.callTargetName(callInst) || "")
      .replace(/^.*\./, "")
      .replace(/^_(?=[a-z])/, "");
    if (name === "scanf") return 0;
    if (name === "fscanf" || name === "sscanf") return 1;
    return printfFormatIndex.get(name);
  }

  /**
   * Dart AOT calls pass arguments on the Dart stack (x15), first argument at
   * the highest address: `stp a0, a1, [x15, -16]!; ...; bl f`. Replay the x15
   * adjustments since the previous control transfer and return the slots
   * pushed below the starting stack pointer, in argument order. Calls with no
   * pushes (allocation and runtime stubs) keep register recovery.
   */
  private recoverDartStackArgs(callIdx: number): RecoveredArgs | undefined {
    const arch = this.ctx.callArgRecovery.archModel();
    if (!arch.isStackPointer("x15") || arch.isStackPointer("sp")) return;
    if (!(this.ctx.r2 as any)?.isDartSnapshot?.()) return;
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
    const slots = new Map<number, { value: IRExpression; addr: number }>();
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
      if (e instanceof MemoryExpression && e.memref.base && !e.memref.index) {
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
        if (
          dst instanceof MemoryExpression && dst.memref.base &&
          !dst.memref.index
        ) {
          const base = isSp(new RegisterExpression(dst.memref.base))
            ? disp
            : derived.get(dst.memref.base.name);
          if (base === undefined) continue;
          slots.set(base + dst.memref.offset, {
            value: substitute(src),
            addr: insts[k].addr,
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
    const snapshot = this.ctx.argSnapshots?.get(insts[callIdx].addr);
    const writtenAfter = (reg: string, from: number) =>
      insts.slice(from, callIdx).some((inst) =>
        instructionExprs(inst).some((effect) =>
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          this.ctx.callArgRecovery.sameRegister(effect.dst.register.name, reg)
        )
      );
    const valueOf = (slot: { value: IRExpression; addr: number }) => {
      const reg = slot.value instanceof RegisterExpression
        ? slot.value.register.name
        : undefined;
      if (reg && snapshot) {
        const from = insts.findIndex((inst) => inst.addr === slot.addr) + 1;
        const expr = writtenAfter(reg, from)
          ? undefined
          : this.snapshotRegisterValue(snapshot.regs, reg);
        const chased = expr && this.chaseSnapshotValue(snapshot, expr);
        if (chased && !this.readsStaleRegister(chased, callIdx)) {
          const mapped = this.mapArgExpr(chased);
          if (mapped !== undefined) return mapped;
        }
      }
      return this.mapArgExpr(slot.value);
    };
    const args = ordered.map(([, slot]) => valueOf(slot));
    // A pushed x0 right after another call is that call's result: nest the
    // producer so the chain reads `print(createFromCharCodes(...))`.
    const consumed = new Set(ordered.map(([, slot]) => slot.addr));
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
  ): RecoveredArgs {
    const provenance: CallSiteProvenance[] = [];

    if (this.ctx.callArgRecovery.usesStackArguments()) {
      const stackArgs = this.ctx.callArgRecovery.recoverStackStoreArgs(
        this.ctx.currentInsts,
        callIdx,
        (expr: IRExpression, suppress?: boolean) =>
          this.mapArgExpr(expr, suppress),
        (op: IROperand, suppress?: boolean) => this.mapArgOperand(op, suppress),
      );
      if (stackArgs.args.length > 0) {
        return {
          args: stackArgs.args,
          confidence: "medium",
          provenance: ["scan-fallback", "stack-stores"],
          consumedAddrs: stackArgs.consumedAddrs,
        };
      }
      // MSVC i386 passes arguments with `push` instead of `mov [esp+off]`.
      const pushedArgs = this.ctx.callArgRecovery.recoverPushedArgs(
        this.ctx.currentInsts,
        callIdx,
        (expr: IRExpression, suppress?: boolean) =>
          this.mapArgExpr(expr, suppress),
        (op: IROperand, suppress?: boolean) => this.mapArgOperand(op, suppress),
      );
      if (pushedArgs.args.length > 0) {
        return {
          args: pushedArgs.args,
          confidence: "medium",
          provenance: ["scan-fallback", "stack-stores"],
          consumedAddrs: pushedArgs.consumedAddrs,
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
    const probeArgs = dispatch || messageInfo?.embeddedSelector
      ? argRegNames.length
      : isObjCMessage
      ? objectiveCMessageProbeArgumentCount(target)
      : coreFoundation
      ? coreFoundation.argumentCount
      : jni
      ? jni.argumentCount
      : 2;
    let found = this.ctx.callArgRecovery.recoverRegisterArgs(
      this.ctx.currentInsts,
      callIdx,
      (expr: IRExpression, suppress?: boolean) =>
        this.mapArgExpr(expr, suppress),
      (op: IROperand, suppress?: boolean) => this.mapArgOperand(op, suppress),
      {
        candidateRegisters: argRegNames,
        minimumArgs: probeArgs,
        stopAtCall: !!callInst.callStorage || isObjCMessage ||
          coreFoundation !== undefined || !!jni,
        requiredRegisters: isObjCMessage
          ? argRegNames
          : coreFoundation
          ? argRegNames.slice(0, coreFoundation.argumentCount)
          : jni
          ? argRegNames.slice(0, jni.argumentCount)
          : undefined,
      },
    );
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
      this.ctx.callArgRecovery.calleeFixedArity(callInst);
    // An unknown indirect call can leave A0 untouched while explicitly
    // preparing A1. Fill that leading gap from a proved entry parameter,
    // keeping the existing two-slot scan bound rather than interpreting
    // unrelated arithmetic in later argument registers as extra arguments.
    const indirectEntryArity = !arity && probeArgs === 2 &&
        this.ctx.callArgRecovery.archModel().isRegister(target) &&
        [...found.keys()].some((name) =>
          this.ctx.callArgRecovery.sameRegister(name, argRegNames[1])
        ) &&
        ![...found.keys()].some((name) =>
          this.ctx.callArgRecovery.sameRegister(name, argRegNames[0])
        ) && this.isStraightLineEntryPrefix(callIdx)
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

    if (
      this.ctx.sourceLanguage === "c" && arity && arity > 1 &&
      arity <= argRegNames.length && argRegNames[0] === "x0" &&
      !callInst.callSummary?.variadic && !found.has("x0") && !found.has("w0") &&
      this.ctx.callArgRecovery.callableParamTypes(callInst)?.[0]?.endsWith(
        "*",
      ) &&
      this.firstPointerReachesCall(callInst, argRegNames.slice(0, arity))
    ) {
      found.set("x0", new VarRefExpr([callInst.addr, callInst.endAddr], "x0"));
    }
    let args = this.ctx.callArgRecovery.buildArgList(
      found,
      indirectEntryArity
        ? argRegNames.slice(0, indirectEntryArity)
        : argRegNames,
    );
    const message = isObjCMessage
      ? decodeObjectiveCMessage(
        new CallExpr([callInst.addr, callInst.endAddr], target, args),
      )
      : undefined;
    if (
      message && !dispatch && !messageInfo?.embeddedSelector &&
      message.requiredCallArgs > args.length
    ) {
      found = this.ctx.callArgRecovery.recoverRegisterArgs(
        this.ctx.currentInsts,
        callIdx,
        (expr: IRExpression, suppress?: boolean) =>
          this.mapArgExpr(expr, suppress),
        (op: IROperand, suppress?: boolean) => this.mapArgOperand(op, suppress),
        {
          candidateRegisters: argRegNames,
          minimumArgs: message.requiredCallArgs,
          stopAtCall: true,
          requiredRegisters: argRegNames.slice(0, message.requiredCallArgs),
        },
      );
      this.recoverCallResultArgument(
        found,
        callIdx,
        argRegNames,
        provenance,
        consumedAddrs,
      );
      this.recoverConditionalArg(found, callIdx, argRegNames, provenance);
      args = this.ctx.callArgRecovery.buildArgList(found, argRegNames);
    }
    // ABIs whose argument registers never alias the return register (win64:
    // rcx/rdx/r8/r9 vs rax) surface a preceding call's result as a bare
    // return-register read after `mov rdx, rax`. Substitute the producing
    // call so the value chain stays visible.
    this.resolveReturnRegisterArgReads(args, callIdx, consumedAddrs);
    const recovered: RecoveredArgs = {
      args,
      confidence: "low",
      provenance,
      consumedAddrs: consumedAddrs.size > 0 ? [...consumedAddrs] : undefined,
    };
    this.completePrintfArgs(callInst, callIdx, recovered);

    this.log.debug(
      `recoverCallArgs: returning args=${
        args.map((a) => a.toString()).join(",")
      }`,
    );
    return {
      args,
      confidence: this.confidenceForProvenance(args, provenance),
      provenance,
      consumedAddrs: recovered.consumedAddrs,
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
    found: Map<string, any>,
    callIdx: number,
    requiredRegisters: string[],
    provenance: CallSiteProvenance[],
  ): void {
    let seeded = false;
    for (const register of requiredRegisters) {
      const alreadyFound = Array.from(found.keys()).some((candidate) =>
        this.ctx.callArgRecovery.sameRegister(candidate, register)
      );
      if (alreadyFound || !this.entryRegisterReaches(register, callIdx)) {
        continue;
      }
      const parameter = functionParameterForRegister(
        this.ctx.currentFunctionParams,
        register,
        this.ctx.callArgRecovery.archModel(),
      );
      if (!parameter) continue;
      found.set(
        register,
        new VarRefExpr([0, 0], parameter.name, parameter.type),
      );
      seeded = true;
    }
    if (seeded && !provenance.includes("entry-parameter")) {
      provenance.push("entry-parameter");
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
    found: Map<string, any>,
    callInst: IRInstruction,
    provenance: CallSiteProvenance[],
  ): void {
    const snapshot = this.ctx.argSnapshots?.get(callInst.addr);
    if (!snapshot) return;
    const recovery = this.ctx.callArgRecovery;
    for (const [register, arg] of found) {
      if (
        !(arg instanceof VarRefExpr) ||
        !recovery.sameRegister(arg.name, register)
      ) continue;
      const value = this.snapshotRegisterValue(snapshot.regs, register);
      if (!(value instanceof RegisterExpression) || !value.register.entry) {
        continue;
      }
      const width = recovery.archModel().registerBitWidth(register);
      if (
        !recovery.sameRegister(value.register.name, register) &&
        (!width ||
          recovery.archModel().registerBitWidth(value.register.name) !== width)
      ) continue;
      const mapped = this.mapArgExpr(value);
      if (
        !(mapped instanceof VarRefExpr) ||
        recovery.archModel().isRegister(mapped.name)
      ) continue;
      found.set(register, mapped);
      if (!provenance.includes("entry-parameter")) {
        provenance.push("entry-parameter");
      }
    }
  }

  // The scan stops at a branch. A unique predecessor may already have
  // loaded the pointer or tested a returned pointer before preparing the
  // remaining arguments. Refer to its register to avoid replaying the load.
  private firstPointerReachesCall(
    call: IRInstruction,
    args: string[],
  ): boolean {
    const start = this.ctx.instructionBlocks?.get(call.addr);
    const block = start === undefined
      ? undefined
      : this.ctx.basicBlocks?.get(start);
    if (!block || block.predecessors.size !== 1) return false;
    const arch = this.ctx.callArgRecovery.archModel();
    const pending = new Set(args.slice(1));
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
      const arg = args.find((name) => arch.registerWriteDefines(dst, name));
      if (!arg || !pending.delete(arg)) return false;
    }
    if (pending.size) return false;
    const [pred] = block.predecessors;
    const branch = pred.instructions.at(-1);
    if (!branch?.isJump() || branch.unlifted?.length || pred === block) {
      return false;
    }
    for (let k = pred.instructions.length - 2; k >= 0; k--) {
      const inst = pred.instructions[k];
      if (inst.unlifted?.length || instructionHasStateBarrier(inst)) {
        return false;
      }
      if (inst.isCall()) {
        return !inst.conditionalCall && inst.endAddr === branch.addr &&
          (inst.callStorage?.returnRegister ?? "x0") === "x0" &&
          branch.mnemonic === "cbz" && branch.fail === start &&
          branch.operands[0] instanceof IRRegister &&
          branch.operands[0].name === "x0";
      }
      const effects = instructionExprs(inst);
      if (!effects.length) return false;
      for (const effect of effects.slice().reverse()) {
        if (!(effect instanceof AssignExpression)) return false;
        if (!(effect.dst instanceof RegisterExpression)) continue;
        const dst = effect.dst.register.name;
        if (arch.sameRegister(dst, "x0")) {
          return dst === "x0" && effect.src instanceof MemoryExpression &&
            effect.src.integer?.bits === arch.registerBitWidth(dst);
        }
      }
    }
    return false;
  }

  private entryRegisterReaches(register: string, callIdx: number): boolean {
    const overlaps = this.ctx.callArgRecovery.archModel().overlappingRegisters(
      register,
    );
    for (let index = 0; index < callIdx; index++) {
      const inst = this.ctx.currentInsts[index];
      if (inst.opcode === IROpcode.Call || inst.isCall()) return false;
      const effects = instructionExprs(inst);
      if (
        !effects.length && inst.opcode === IROpcode.Assign &&
        inst.operands[0] instanceof IRRegister &&
        overlaps.has(inst.operands[0].name)
      ) return false;
      for (const effect of effects) {
        if (!(effect instanceof AssignExpression)) continue;
        if (
          effect.dst instanceof RegisterExpression &&
          overlaps.has(effect.dst.register.name)
        ) {
          return false;
        }
      }
    }
    return true;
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

  private completeCoreFoundationVarargs(
    callInst: IRInstruction,
    callIdx: number,
    target: string | undefined,
    recovered: RecoveredArgs,
  ): void {
    if (!target || this.ctx.callArgRecovery.usesStackArguments()) return;
    const info = coreFoundationCallInfo(target);
    if (!info?.variadic || recovered.args.length < info.argumentCount) return;

    const spills = this.collectVarargSpills(callIdx);
    if (spills.length === 0) return;
    const argRegisters = this.ctx.callArgRecovery.getArgRegisters();
    if (
      argRegisters[0] &&
      this.ctx.callArgRecovery.sameRegister(argRegisters[0], "x0")
    ) {
      // Darwin arm64 places every unnamed variadic argument on the stack;
      // reaching-def snapshots may still contain unrelated stale x3-x7 values.
      recovered.args = recovered.args.slice(0, info.argumentCount);
    }
    const consumed = new Set(recovered.consumedAddrs || []);
    for (const spill of spills) {
      recovered.args.push(spill.arg);
      if (spill.consumedAddr !== undefined) consumed.add(spill.consumedAddr);
    }
    recovered.provenance.push("local-store");
    recovered.consumedAddrs = [...consumed];
    this.log.debug(
      `Recovered ${spills.length} stack vararg(s) for ${target} @0x${
        callInst.addr.toString(16)
      }`,
    );
  }

  private chooseRecoveredArgs(
    callInst: IRInstruction,
    snapshotArgs: RecoveredArgs,
    scannedArgs: RecoveredArgs,
  ): RecoveredArgs {
    if (snapshotArgs.args.length === 0) return scannedArgs;
    if (scannedArgs.args.length === 0) return snapshotArgs;

    // Reaching-def memory snapshots retain old outgoing stack slots across
    // calls. A contiguous set of stores immediately before an i386/cdecl call
    // is the authoritative argument list and also identifies setup stores to
    // remove from the emitted body.
    if (
      this.ctx.callArgRecovery.usesStackArguments() &&
      scannedArgs.provenance.includes("stack-stores")
    ) {
      return scannedArgs;
    }

    const spelled = snapshotArgs.args.length;
    const snapshotScore = this.recoveryScore(callInst, snapshotArgs, spelled);
    const scannedScore = this.recoveryScore(callInst, scannedArgs, spelled);
    if (
      scannedScore === snapshotScore &&
      scannedArgs.provenance.includes("call-result")
    ) {
      return scannedArgs;
    }
    if (scannedScore > snapshotScore) return scannedArgs;
    // The snapshot stops at the first slot whose frozen value went stale
    // (`ldr x1, [x21]` before an epilogue restores x21); the scan still saw
    // that later slots were prepared. Keep the snapshot's better leading
    // spellings and the scan's remaining slots, whose defining statements
    // stay in the body when the scan consumed none of them.
    if (
      scannedArgs.args.length > spelled && !scannedArgs.consumedAddrs?.length
    ) {
      return {
        ...snapshotArgs,
        args: [...snapshotArgs.args, ...scannedArgs.args.slice(spelled)],
        provenance: [
          ...new Set([...snapshotArgs.provenance, ...scannedArgs.provenance]),
        ],
      };
    }
    return snapshotArgs;
  }

  /**
   * `spelled` is how many leading slots the snapshot recovery filled; a
   * register in a later slot is one whose snapshot value was rejected as
   * stale, so the scan's register spelling is the honest one there.
   */
  private recoveryScore(
    callInst: IRInstruction,
    recovered: RecoveredArgs,
    spelled: number,
  ): number {
    const snapshot = this.ctx.argSnapshots?.get(callInst.addr);
    let score = recovered.args.length;

    recovered.args.forEach((arg, i) => {
      if (arg instanceof ConstExpr) {
        score += typeof arg.value === "string" ? 4 : 1;
      } else if (arg instanceof CallExpr) {
        score += 3;
      } else if (arg instanceof VarRefExpr) {
        score += this.varRefScore(arg, i < spelled ? snapshot : undefined);
      } else if (
        this.ctx.callArgRecovery.recompile && arg instanceof UnaryExpr &&
        arg.op === UnaryOperator.AddressOf &&
        arg.operand instanceof VarRefExpr
      ) {
        score += this.varRefScore(
          arg.operand,
          i < spelled ? snapshot : undefined,
        );
      } else {
        score += 2;
      }
    });

    return score;
  }

  private varRefScore(
    arg: VarRefExpr,
    snapshot: CallSiteSnapshot | undefined,
  ): number {
    if (
      this.ctx.currentFunctionParams?.some((param) => param.name === arg.name)
    ) {
      return 3;
    }
    for (const name of this.ctx.localVarMap.values()) {
      if (name === arg.name) return 3;
    }
    if (arg.name.startsWith("str.")) return 4;
    // A raw register the snapshot resolved to a value is a worse spelling
    // than that value; one the snapshot could not resolve (killed at a
    // merge) is the honest spelling of a path-dependent argument.
    return snapshot?.regs.get(arg.name) ? -2 : 2;
  }

  /** Follow full-width copies of a stack address within this block.
   * Reaching definitions may have already expanded the frame pointer. */
  private stackArgument(
    index: number,
    reg: string,
    pointerArgument = false,
  ): ExprNode | undefined {
    const {
      currentInsts: insts,
      instructionBlocks,
      callArgRecovery,
      exprMapper,
    } = this.ctx;
    const aggregates = callArgRecovery.recompile?.stackObjects;
    if (!aggregates?.size && !pointerArgument) return;
    const arch = callArgRecovery.archModel();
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
        if (!arch.sameRegister(dst.name, reg)) continue;
        if (dst.name !== reg || dst.size !== arch.stackSlotSize() * 8) return;
        const address = aggregates?.get(effect.src) ??
          (pointerArgument && effect.src instanceof BinaryOpExpression
            ? exprMapper.stackObjectAddress(effect.src, true)
            : undefined);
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
  ): RecoveredArgs {
    const snapshot = this.ctx.argSnapshots?.get(callInst.addr);
    if (!snapshot) return this.emptyRecovery();

    const recovered = this.ctx.callArgRecovery.usesStackArguments()
      ? this.recoverSnapshotStackArgs(snapshot)
      : this.recoverSnapshotRegisterArgs(
        snapshot,
        argRegNames,
        callIdx,
        this.ctx.callArgRecovery.callableParamTypes(callInst),
      );
    this.completePrintfArgs(callInst, callIdx, recovered);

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
      const expr = this.snapshotRegisterValue(snapshot.regs, reg);
      if (!expr) break;
      const chased = this.chaseSnapshotValue(snapshot, expr);
      // A frozen value that spells a register a call or merge had already
      // killed (`x21 = x0` right after `bl`, then `x1 = x21`) names a value
      // the snapshot does not know. That register may have been rewritten
      // since, so spelling it at the call would be stale; leave the rest to
      // the instruction scan, which follows the copies and the producing
      // call.
      if (this.readsStaleRegister(chased, callIdx)) break;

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
      const name = current.register.name;
      if (visited.has(name)) break;
      visited.add(name);

      const next = this.snapshotRegisterValue(snapshot.regs, name);
      if (!next) break;
      current = next;
    }

    return current instanceof ConstantExpression ? current : expr;
  }

  /**
   * Whether a frozen snapshot value reads a register that was rewritten
   * between the instruction that froze the read (recorded by
   * reaching-definitions when the register's value was unknown there) and
   * the call: spelling the register at the call would name the NEW value.
   */
  private readsStaleRegister(
    expr: IRExpression | undefined,
    callIdx: number,
  ): boolean {
    const arch = this.ctx.callArgRecovery.archModel();
    const stale = (reg: IRRegister | undefined): boolean => {
      if (!reg || reg.entry || reg.readAt === undefined) return false;
      if (!arch.isGeneralPurposeRegister(reg.name)) return false;
      const readIdx = this.ctx.currentInsts.findIndex((inst) =>
        inst.addr === reg.readAt
      );
      if (readIdx < 0) return true;
      // The reading instruction itself may rewrite the register in a later
      // effect (`xchg` lifts to a swap through a temporary).
      for (let k = readIdx; k < callIdx; k++) {
        for (const effect of instructionExprs(this.ctx.currentInsts[k])) {
          if (!(effect instanceof AssignExpression)) continue;
          const dst = effect.dst;
          if (
            dst instanceof RegisterExpression &&
            this.ctx.callArgRecovery.sameRegister(dst.register.name, reg.name)
          ) {
            return true;
          }
        }
      }
      return false;
    };
    if (!expr) return false;
    if (expr instanceof RegisterExpression) return stale(expr.register);
    if (expr instanceof BinaryOpExpression) {
      return this.readsStaleRegister(expr.left, callIdx) ||
        this.readsStaleRegister(expr.right, callIdx);
    }
    if (expr instanceof UnaryOpExpression) {
      return this.readsStaleRegister(expr.operand, callIdx);
    }
    if (expr instanceof ConditionalExpression) {
      return this.readsStaleRegister(expr.condition, callIdx) ||
        this.readsStaleRegister(expr.whenTrue, callIdx) ||
        this.readsStaleRegister(expr.whenFalse, callIdx);
    }
    if (expr instanceof MemoryExpression) {
      return stale(expr.memref.base) || stale(expr.memref.index);
    }
    return false;
  }

  private snapshotRegisterValue(
    regs: Map<string, IRExpression | null>,
    wanted: string,
  ): IRExpression | undefined {
    for (const [reg, expr] of regs.entries()) {
      if (expr && this.ctx.callArgRecovery.sameRegister(reg, wanted)) {
        return expr;
      }
    }
    return undefined;
  }

  private recoverSnapshotStackArgs(
    snapshot: CallSiteSnapshot,
  ): RecoveredArgs {
    const stores = Array.from(snapshot.mem.entries())
      .map(([key, expr]) => ({ slot: this.stackArgSlot(key), expr }))
      .filter((store): store is { slot: number; expr: IRExpression } =>
        store.slot !== undefined && store.slot >= 0 && !!store.expr
      )
      .sort((a, b) => a.slot - b.slot);

    const args: ExprNode[] = [];
    const slotSize = this.ctx.callArgRecovery.archModel().stackSlotSize();
    for (let slot = 0;; slot += slotSize) {
      const store = stores.find((candidate) => candidate.slot === slot);
      if (!store) break;
      const mapped = this.ctx.exprMapper.mapExpr(store.expr);
      if (mapped === undefined) break;
      args.push(mapped);
    }

    return args.length > 0
      ? { args, confidence: "high", provenance: ["reaching-def-stack"] }
      : this.emptyRecovery();
  }

  private stackArgSlot(key: string): number | undefined {
    const [base, offsetText] = key.split(":");
    if (!this.ctx.callArgRecovery.isStackPointer(base?.toLowerCase())) {
      return undefined;
    }

    const offset = Number(offsetText);
    return Number.isFinite(offset) ? offset : undefined;
  }

  private completePrintfArgs(
    callInst: IRInstruction,
    callIdx: number,
    recovered: RecoveredArgs,
  ): void {
    const args = recovered.args;
    if (
      args.length === 0 || args.length >= 2 || args[0] instanceof CallExpr ||
      !this.isPrintfLikeCall(callInst)
    ) {
      return;
    }

    // Variadic arguments travel through outgoing stack slots (sp+0, sp+8,
    // ...); collect every spill store feeding this call, in slot order.
    const spills = this.collectVarargSpills(callIdx);
    if (spills.length > 0) {
      const consumed = new Set(recovered.consumedAddrs || []);
      for (const spill of spills) {
        args.push(spill.arg);
        if (spill.consumedAddr !== undefined) consumed.add(spill.consumedAddr);
      }
      recovered.provenance.push("local-store");
      recovered.consumedAddrs = [...consumed];
      return;
    }

    if (
      this.ctx.callArgRecovery.recompile &&
      this.ctx.callArgRecovery.archModel().passesVarargsInRegisters()
    ) return;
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

  /**
   * Stack-slot spill stores that feed a variadic call: scan back within the
   * call's own block for stores to non-negative stack-pointer offsets and
   * keep the contiguous run of argument slots starting at sp+0. Stops at
   * control flow or another call so unrelated saves (e.g. prologue stp
   * pairs) are not misread as arguments.
   */
  private collectVarargSpills(
    callIdx: number,
  ): Array<{ arg: ExprNode; consumedAddr?: number }> {
    const found = new Map<number, { arg: ExprNode; consumedAddr?: number }>();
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
      if (instructionHasStateBarrier(inst)) break;
      if (
        inst.opcode === IROpcode.Call || inst.isCall() ||
        inst.opcode === IROpcode.CJmp || inst.opcode === IROpcode.Jmp
      ) {
        break;
      }
      for (const e of instructionExprs(inst)) {
        if (!(e instanceof AssignExpression)) continue;
        const dst = e.dst as any;
        const mr = dst instanceof MemoryExpression
          ? dst.memref
          : (dst instanceof IRMemoryRef ? dst : undefined);
        if (!mr?.base || typeof mr.offset !== "number" || mr.offset < 0) {
          continue;
        }
        const offset = this.outgoingStackOffset(mr, j);
        if (offset === undefined || found.has(offset)) continue;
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
          this.ctx.callArgRecovery.sameRegister(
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

    const slotSize = 8;
    const run: Array<{ arg: ExprNode; consumedAddr?: number }> = [];
    for (let off = 0; found.has(off); off += slotSize) {
      run.push(found.get(off)!);
    }
    return run;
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
          this.ctx.callArgRecovery.archModel(),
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
    if (
      !target || !summary || summary.address !== target || summary.variadic ||
      summary.attributes.library || summary.doesNotReturn ||
      call.conditionalCall ||
      !/^(?:str|stp)$/.test(currentInsts[idx - 1]?.mnemonic ?? "") ||
      !/^(?:c|cpp|c\+\+|cxx)$/i.test(GlobalConfig.getString("lang") || "C") ||
      !/^(darwin|macos|ios)$/.test(r2?.getSyscallConvention?.().os ?? "")
    ) return;
    const info = r2?.getFunctionAt?.(target);
    if (!r2 || !info || info.size <= 0 || info.size > 128) return;
    const spills = this.collectVarargSpills(idx);
    if (spills.length < 2) return;
    const prototype = r2.getFunctionType?.(summary.name);
    if (prototype && !prototype.reflowInferredSignature) return;
    try {
      const count = countedStackVarargs(r2.getFunctionCFG(target));
      if (count !== spills.length) return;
      return {
        args: [
          new ConstExpr([call.addr, call.endAddr], count),
          ...spills.map((s) => s.arg),
        ],
        confidence: "medium",
        provenance: ["stack-stores"],
        consumedAddrs: [
          ...new Set(
            spills.flatMap((s) =>
              s.consumedAddr === undefined ? [] : [s.consumedAddr]
            ),
          ),
        ],
      };
    } catch (error) {
      this.log.debug("Cannot check variadic loop: " + error);
    }
  }

  private outgoingStackOffset(
    memref: IRMemoryRef,
    storeIdx: number,
  ): number | undefined {
    if (typeof memref.offset !== "number" || memref.offset < 0) {
      return undefined;
    }
    const base = memref.base?.name;
    if (!base) return undefined;
    return this.isStackPointerValue(base, storeIdx, new Set())
      ? memref.offset
      : undefined;
  }

  private isStackPointerValue(
    register: string,
    beforeIdx: number,
    visited: Set<string>,
  ): boolean {
    if (this.ctx.callArgRecovery.isStackPointer(register)) return true;
    const key = register.toLowerCase();
    if (visited.has(key)) return false;
    visited.add(key);
    const definition = this.previousRegisterDefinition(register, beforeIdx);
    return definition?.src instanceof RegisterExpression &&
      this.isStackPointerValue(
        definition.src.register.name,
        definition.idx,
        visited,
      );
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
    const arch = this.ctx.callArgRecovery.archModel();
    const regName = src.register.name;
    const baseName = memref.base?.name;

    for (let j = storeIdx + 1; j < this.ctx.currentInsts.length; j++) {
      for (const e of instructionExprs(this.ctx.currentInsts[j])) {
        if (!(e instanceof AssignExpression)) continue;
        const dst = e.dst;
        if (!(dst instanceof RegisterExpression)) continue;
        if (!arch.sameRegister(dst.register.name, regName)) continue;
        const loadSrc = e.src as any;
        const mr = loadSrc instanceof MemoryExpression
          ? loadSrc.memref
          : (loadSrc instanceof IRMemoryRef ? loadSrc : undefined);
        if (!mr) continue;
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
    const arch = this.ctx.callArgRecovery.archModel();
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
      this.ctx.callArgRecovery.archModel(),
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
    const cached = (inst as any).callTarget;
    // A call through an unnamed `__stubs` veneer (`fcn.<addr>`) resolves to the
    // method it forwards to, so C++ calls read as the method, not `fcn_...`.
    // Applied even to a cached name, since IR building caches the raw stub.
    const stub = String(cached ?? "").match(/^(?:fcn|func)\.([0-9a-fA-F]+)$/) ??
      undefined;
    if (typeof cached === "string" && cached && !stub) return cached;
    if (stub) {
      const stubAddr = Number.isFinite(Number((inst as any).callTargetAddr))
        ? Number((inst as any).callTargetAddr)
        : parseInt(stub[1], 16);
      const target = (this.ctx.r2 as any)?.resolveStubTarget?.(stubAddr);
      if (typeof target === "string" && target) {
        (inst as any).callTarget = target;
        return target;
      }
      return cached;
    }
    const displayOperands = (inst as any).displayOperands;
    const operand = Array.isArray(displayOperands) && displayOperands.length > 0
      ? displayOperands[0]
      : inst.operands?.[0];
    if (!operand) return undefined;
    const name = operand.toString?.() ?? String(operand);
    const opStub = name.match(/^(?:fcn|func)\.([0-9a-fA-F]+)$/);
    if (opStub) {
      const stubAddr = Number.isFinite(Number((inst as any).callTargetAddr))
        ? Number((inst as any).callTargetAddr)
        : parseInt(opStub[1], 16);
      const target = (this.ctx.r2 as any)?.resolveStubTarget?.(stubAddr);
      if (typeof target === "string" && target) {
        (inst as any).callTarget = target;
        return target;
      }
    }
    if (
      this.ctx.callArgRecovery.archModel().isRegister(name) &&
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
        (inst as any).callTarget = target;
        return target;
      }
    }
    return name || undefined;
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
    const callIdx = this.ctx.currentInsts.indexOf(callInst);
    if (callIdx < 0) return undefined;
    return this.resolveObjectiveCTargetRegister(
      register,
      callIdx,
      new Set<string>(),
    );
  }

  private resolveObjectiveCTargetRegister(
    register: string,
    beforeIdx: number,
    visited: Set<string>,
  ): string | undefined {
    const key = `target:${register}:${beforeIdx}`;
    if (visited.has(key)) return undefined;
    visited.add(key);

    const definition = this.previousRegisterDefinition(register, beforeIdx);
    if (!definition) return undefined;
    return this.resolveObjectiveCTargetExpression(
      definition.src,
      definition.idx,
      visited,
    );
  }

  private resolveObjectiveCTargetExpression(
    expr: IRExpression,
    beforeIdx: number,
    visited: Set<string>,
  ): string | undefined {
    if (expr instanceof RegisterExpression) {
      return this.resolveObjectiveCTargetRegister(
        expr.register.name,
        beforeIdx,
        visited,
      );
    }
    if (expr instanceof ConstantExpression) {
      return this.objectiveCTargetAt(this.safeAddress(expr.constant.value));
    }
    if (!(expr instanceof MemoryExpression)) return undefined;

    const slot = stackSlotFromMemoryRef(
      expr.memref,
      this.ctx.callArgRecovery.archModel(),
    );
    if (slot) {
      const stored = this.previousStackStore(slot, beforeIdx);
      return stored
        ? this.resolveObjectiveCTargetExpression(
          stored.src,
          stored.idx,
          visited,
        )
        : undefined;
    }

    const ref = expr.memref;
    if (!ref.base || ref.index) return undefined;
    const base = this.resolveConstantRegister(
      ref.base.name,
      beforeIdx,
      visited,
    );
    return base === undefined
      ? undefined
      : this.objectiveCTargetAt(base + (ref.offset || 0));
  }

  private resolveConstantRegister(
    register: string,
    beforeIdx: number,
    visited: Set<string>,
  ): number | undefined {
    const key = `constant:${register}:${beforeIdx}`;
    if (visited.has(key)) return undefined;
    visited.add(key);

    const definition = this.previousRegisterDefinition(register, beforeIdx);
    if (!definition) return undefined;
    if (definition.src instanceof ConstantExpression) {
      return this.safeAddress(definition.src.constant.value);
    }
    if (definition.src instanceof RegisterExpression) {
      return this.resolveConstantRegister(
        definition.src.register.name,
        definition.idx,
        visited,
      );
    }
    return undefined;
  }

  private previousRegisterDefinition(
    register: string,
    beforeIdx: number,
  ): { src: IRExpression; idx: number } | undefined {
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (instructionHasStateBarrier(inst)) return undefined;
      if (
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
        inst.opcode === IROpcode.Ret || inst.opcode === IROpcode.Call ||
        inst.isCall()
      ) {
        return undefined;
      }
      const effects = instructionExprs(inst);
      for (let effectIdx = effects.length - 1; effectIdx >= 0; effectIdx--) {
        const effect = effects[effectIdx];
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (
          dst instanceof RegisterExpression &&
          this.ctx.callArgRecovery.sameRegister(dst.register.name, register)
        ) {
          return { src: effect.src, idx };
        }
      }
    }
    return undefined;
  }

  private previousStackStore(
    wanted: NonNullable<ReturnType<typeof stackSlotFromMemoryRef>>,
    beforeIdx: number,
  ): { src: IRExpression; idx: number } | undefined {
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (instructionHasStateBarrier(inst)) return undefined;
      if (
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
        inst.opcode === IROpcode.Ret
      ) {
        return undefined;
      }
      const effects = instructionExprs(inst);
      for (let effectIdx = effects.length - 1; effectIdx >= 0; effectIdx--) {
        const effect = effects[effectIdx];
        if (
          !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof MemoryExpression)
        ) {
          continue;
        }
        const slot = stackSlotFromMemoryRef(
          effect.dst.memref,
          this.ctx.callArgRecovery.archModel(),
        );
        if (
          slot?.base === wanted.base && slot.baseRole === wanted.baseRole &&
          slot.offset === wanted.offset
        ) {
          return { src: effect.src, idx };
        }
      }
    }
    return undefined;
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
    if (typeof value === "bigint") {
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        return undefined;
      }
      return Number(value);
    }
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }

  private looksLikeFunctionName(name: string | undefined): boolean {
    return !!name &&
      (isObjectiveCMessageSend(name) ||
        (/^(?:sym\.|dbg\.|fcn\.|sub\.)/.test(name) &&
          !/^sym\.func\.[0-9a-f]+$/i.test(name)));
  }

  private isPrintfLikeCall(callInst: IRInstruction): boolean {
    return this.printfFormatIndex(callInst) !== undefined;
  }

  private recoverConditionalArg(
    found: Map<string, any>,
    callIdx: number,
    argRegNames: string[],
    provenance: CallSiteProvenance[],
  ): void {
    const hasRecoveredArg = (reg: string): boolean => {
      for (const candidate of found.keys()) {
        if (this.ctx.callArgRecovery.sameRegister(candidate, reg)) return true;
      }
      return false;
    };

    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const inst = this.ctx.currentInsts[j];
      if (instructionHasStateBarrier(inst)) break;
      const csel = this.ctx.cfSynthesizer.extractConditionalFromCsel(
        inst,
        j,
        this.ctx.currentInsts,
        (expr: IRExpression) => this.ctx.exprMapper.mapExpr(expr),
        (op: IROperand) => this.mapConditionOperand(op),
      );
      if (csel && argRegNames.includes(csel.dst)) {
        if (!hasRecoveredArg(csel.dst)) {
          found.set(csel.dst, csel.expr);
          provenance.push("conditional-move");
        }
        break;
      }
    }
  }

  private mapConditionOperand(op: IROperand): ExprNode {
    const mapped = this.ctx.exprMapper.mapOperand(op);
    if (mapped instanceof VarRefExpr) {
      const parameter = functionParameterForRegister(
        this.ctx.currentFunctionParams,
        mapped.name,
        this.ctx.callArgRecovery.archModel(),
      );
      if (parameter) {
        return new VarRefExpr(
          mapped.addrRange,
          parameter.name,
          parameter.type ?? mapped.typeInfo,
        );
      }
    }
    return mapped;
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
        !this.ctx.callArgRecovery.sameRegister(next.dst.register.name, name)
      ) return;
      const matches = recovered.args.filter((arg) =>
        arg instanceof VarRefExpr &&
        this.ctx.callArgRecovery.sameRegister(arg.name, name)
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
      if (!this.ctx.callArgRecovery.archModel().isRegister(arg.name)) continue;
      const prevCall = this.findPreviousCallResult(callIdx, arg.name);
      if (!prevCall) continue;
      const prevFact = (prevCall as any).callSiteFact as
        | CallSiteFact
        | undefined;
      const fnName = prevFact?.target || this.callTargetName(prevCall) ||
        "<unknown>";
      const call = prevFact?.returnValue ??
        new CallExpr(
          [prevCall.addr, prevCall.endAddr],
          fnName,
          prevFact ? [...prevFact.args] : [],
        );
      if (prevFact) prevFact.returnValue = call;
      args[index] = call;
      consumedAddrs?.add(prevCall.addr);
    }
  }

  private recoverCallResultArgument(
    found: Map<string, any>,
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
      const fact = (copied as any).callSiteFact as CallSiteFact | undefined;
      const name = fact?.target || this.callTargetName(copied) || "<unknown>";
      found.set(
        reg,
        fact?.returnValue ||
          new CallExpr(
            [copied.addr, copied.endAddr],
            name,
            fact ? [...fact.args] : [],
          ),
      );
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
      argRegNames.find((reg) => this.ctx.callArgRecovery.isReturnRegister(reg));
    if (!retReg) return;

    const prevCall = this.findPreviousCallResult(callIdx, retReg, true);
    if (!prevCall) return;
    if (!this.findPreviousCallResult(callIdx, retReg)) {
      // Other readers share the result: it stays a statement of its own and
      // this call reads the register it defined, never an older value.
      found.set(
        retReg,
        new VarRefExpr([consumer.addr, consumer.endAddr], retReg),
      );
      return;
    }

    const prevFact = (prevCall as any).callSiteFact as
      | CallSiteFact
      | undefined;
    const fnName = prevFact?.target || this.callTargetName(prevCall) ||
      "<unknown>";
    const call = prevFact?.returnValue ||
      new CallExpr(
        [prevCall.addr, prevCall.endAddr],
        fnName,
        prevFact ? [...prevFact.args] : [],
      );
    found.set(retReg, call);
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
    const recovery = this.ctx.callArgRecovery;
    if (!recovery.archModel().isRegister(register)) return undefined;
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 20); j--) {
      const inst = this.ctx.currentInsts[j];
      if (instructionHasStateBarrier(inst)) return undefined;
      if (inst.opcode === IROpcode.Call || inst.isCall()) return undefined;
      for (const effect of instructionExprs(inst)) {
        if (
          !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof RegisterExpression) ||
          !recovery.sameRegister(effect.dst.register.name, register)
        ) {
          continue;
        }
        const src = effect.src;
        const previous = this.ctx.currentInsts[j - 1];
        if (
          !(src instanceof RegisterExpression) || !previous?.isCall() ||
          arcOperandRegister(this.callTargetName(previous) ?? "") ||
          !(previous.callStorage?.returnRegister
            ? recovery.sameRegister(
              previous.callStorage.returnRegister,
              src.register.name,
            )
            : recovery.isPrimaryReturnRegister(src.register.name))
        ) return undefined;
        // Another reader of the result between the copy and this call needs
        // the producer to stay a statement of its own.
        return this.readsBetween(
            [register, src.register.name],
            j + 1,
            callIdx,
          )
          ? undefined
          : previous;
      }
    }
    return undefined;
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
    const recovery = this.ctx.callArgRecovery;
    const matches = (register?: IRRegister) =>
      !!register &&
      registers.some((name) => recovery.sameRegister(name, register.name));
    for (let index = start; index < end; index++) {
      const copy = this.ctx.currentInsts[index].expr;
      if (
        copy instanceof AssignExpression &&
        copy.dst instanceof RegisterExpression &&
        copy.src instanceof RegisterExpression &&
        instructionExprs(this.ctx.currentInsts[index]).length === 1 &&
        matches(copy.src.register) && !matches(copy.dst.register) &&
        recovery.getArgumentIndex(copy.dst.register.name) >= 0 &&
        !recovery.archModel().isPreservedByCall(
          this.ctx.currentInsts[end],
          copy.dst.register.name,
        ) &&
        !this.readsBetween([copy.dst.register.name], index + 1, end)
      ) continue;
      if (this.isArgumentPush(this.ctx.currentInsts[index], matches)) continue;
      let read = false;
      const visit = (expr: IRExpression) => {
        if (expr instanceof RegisterExpression) {
          read ||= matches(expr.register);
        } else if (expr instanceof MemoryExpression) {
          read ||= matches(expr.memref.base) || matches(expr.memref.index);
        }
      };
      for (const effect of instructionExprs(this.ctx.currentInsts[index])) {
        if (effect instanceof AssignExpression) {
          // A register destination is a write; a memory one reads its address.
          if (effect.dst instanceof MemoryExpression) visit(effect.dst);
          walkIRExpression(effect.src, { visitExpression: visit });
        } else walkIRExpression(effect, { visitExpression: visit });
        if (read) return true;
      }
    }
    return false;
  }

  /**
   * The call whose result reaches `retReg` at `callIdx`. Unless `shared`, it
   * must also be the result's only reader: folding a producer into this
   * call's arguments would strand any other reader with a stale register.
   */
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
    const arch = this.ctx.callArgRecovery.archModel();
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
        let reads = false;
        walkIRExpression(src, {
          visitExpression: (e: IRExpression) => {
            if (e instanceof RegisterExpression) reads ||= matches(e.register);
          },
        });
        if (reads) return false;
        continue;
      }
      if (!(dst instanceof MemoryExpression)) return false;
      const base = dst.memref.base?.name;
      if (!base || (!arch.isStackPointer(base) && !temps.has(base))) {
        return false;
      }
      if (!(src instanceof RegisterExpression)) return false;
      if (matches(src.register)) pushes = true;
    }
    return movesStack && pushes;
  }

  private findPreviousCallResult(
    callIdx: number,
    retReg: string,
    shared = false,
  ): IRInstruction | undefined {
    const names = new Set([retReg]);
    const call = this.ctx.currentInsts[callIdx];
    const callBlock = this.ctx.instructionBlocks?.get(call.addr);

    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 20); j--) {
      const inst = this.ctx.currentInsts[j];
      if (instructionHasStateBarrier(inst)) return undefined;
      if (
        callBlock !== undefined &&
        this.ctx.instructionBlocks?.get(inst.addr) !== callBlock
      ) {
        return undefined;
      }
      if (inst.opcode === IROpcode.Call || inst.isCall()) {
        if (arcOperandRegister(this.callTargetName(inst) ?? "")) {
          return undefined;
        }
        const storage = inst.callStorage?.returnRegister;
        return (storage
            ? this.ctx.callArgRecovery.sameRegister(storage, retReg)
            : this.ctx.callArgRecovery.isPrimaryReturnRegister(retReg)) &&
            (shared || !this.readsBetween([retReg], j + 1, callIdx))
          ? inst
          : undefined;
      }
      if (
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
        inst.opcode === IROpcode.Ret
      ) {
        return undefined;
      }

      for (const effect of instructionExprs(inst)) {
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (
          dst instanceof RegisterExpression &&
          Array.from(names).some((name) =>
            this.ctx.callArgRecovery.sameRegister(name, dst.register.name)
          )
        ) {
          return undefined;
        }
      }
    }

    return undefined;
  }

  private recoverSecondArgFromLocals(
    callIdx: number,
  ): { arg: ExprNode; consumedAddr?: number } | undefined {
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const prev = this.ctx.currentInsts[j];
      if (instructionHasStateBarrier(prev)) break;
      if (!(prev.expr instanceof AssignExpression)) continue;

      const slot = stackStoreSlotFromInstruction(
        prev,
        this.ctx.callArgRecovery.archModel(),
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

    const snapshot = this.ctx.argSnapshots?.get(store.addr);
    if (!snapshot) return undefined;

    const value = this.snapshotRegisterValue(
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
    const snapshot = this.ctx.argSnapshots?.get(store.addr);
    if (!snapshot) return false;
    const value = this.snapshotRegisterValue(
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
