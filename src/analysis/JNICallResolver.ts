// Resolve indirect calls through the JNIEnv/JavaVM function tables.

import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  IRExpression,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
  type TypeInfo,
} from "../ir/IR.ts";
import { CallArgRecovery } from "../structurer/CallArgRecovery.ts";
import {
  isJNIExportName,
  jniDispatchCallAtOffset,
  type JNIInterfaceKind,
  normalizeJNIName,
} from "../semantics/JNI.ts";
import { functionParameterIndexForRegister } from "./FunctionParameterStorage.ts";

export interface JNICallResolverParameter {
  name: string;
  type?: TypeInfo | { name?: string; underlyingType?: unknown } | string;
}

export interface JNICallResolverContext {
  currentInsts: IRInstruction[];
  callArgRecovery: CallArgRecovery;
  currentFunctionName?: string;
  currentFunctionParams?: JNICallResolverParameter[];
}

interface RegisterDefinition {
  src: IRExpression;
  idx: number;
}

interface DefinitionScan {
  definition?: RegisterDefinition;
  /** A call, control-flow edge, or partial alias write blocked the scan. */
  blocked: boolean;
}

interface ResolvedLoad {
  memory: MemoryExpression;
  idx: number;
}

interface RootOrigin {
  parameterIndex?: number;
  interfaceKind?: JNIInterfaceKind;
}

interface AddressKey {
  base: string;
  offset: number;
}

/**
 * Recognize the C JNI dispatch shape without relying on architecture-specific
 * register names:
 *
 *     table  = *(handle)
 *     target = *(table + memberOffset)
 *     call target
 *
 * The backwards walk is deliberately local. Crossing a call or control-flow
 * instruction would turn a structural match into speculation about reaching
 * definitions, so such candidates are left unresolved.
 */
export class JNICallResolver {
  constructor(private ctx: JNICallResolverContext) {}

  resolve(callInst: IRInstruction): string | undefined {
    if (!(callInst.opcode === IROpcode.Call || callInst.isCall())) {
      return undefined;
    }

    const callIdx = this.ctx.currentInsts.indexOf(callInst);
    if (callIdx < 0) return undefined;

    const targetRegister = this.callTargetRegister(callInst);
    if (!targetRegister) return undefined;

    const targetLoad = this.resolveRegisterLoad(
      targetRegister,
      callIdx,
      new Set<string>(),
    );
    if (!targetLoad) return undefined;

    const targetRef = targetLoad.memory.memref;
    if (
      !targetRef.base || targetRef.index ||
      !Number.isInteger(targetRef.offset) || targetRef.offset < 0
    ) {
      return undefined;
    }

    const tableRegister = targetRef.base.name;
    const tableLoad = this.resolveRegisterLoad(
      tableRegister,
      targetLoad.idx,
      new Set<string>(),
    );
    if (!tableLoad) return undefined;

    const tableRef = tableLoad.memory.memref;
    // JNI handles point at a table pointer. Indexed or displaced roots are a
    // different data structure and must not be mistaken for JNI dispatch.
    if (!tableRef.base || tableRef.index || tableRef.offset !== 0) {
      return undefined;
    }

    const root = this.traceRootOrigin(
      tableRef.base.name,
      tableLoad.idx,
      new Set<string>(),
    );
    const interfaceKind = this.chooseInterfaceKind(root);
    if (!interfaceKind) return undefined;

    const pointerBits = this.ctx.callArgRecovery.pointerSizeForRegister(
      tableRegister,
    ) * 8;
    return jniDispatchCallAtOffset(
      interfaceKind,
      targetRef.offset,
      pointerBits,
    )?.name;
  }

  private callTargetRegister(callInst: IRInstruction): string | undefined {
    const displayOperands = (callInst as any).displayOperands;
    const operand = Array.isArray(displayOperands) && displayOperands.length > 0
      ? displayOperands[0]
      : callInst.operands?.[0];
    if (!operand) return undefined;

    const name = operand instanceof RegisterExpression
      ? operand.register.name
      : typeof (operand as any).name === "string"
      ? (operand as any).name
      : operand.toString?.() ?? String(operand);
    return this.ctx.callArgRecovery.archModel().isRegister(name)
      ? name
      : undefined;
  }

  /** Follow register-to-register copies until the defining memory load. */
  private resolveRegisterLoad(
    register: string,
    beforeIdx: number,
    visited: Set<string>,
  ): ResolvedLoad | undefined {
    const key = `${register}:${beforeIdx}`;
    if (visited.has(key)) return undefined;
    visited.add(key);

    const scan = this.previousRegisterDefinition(register, beforeIdx);
    const definition = scan.definition;
    if (!definition) return undefined;
    if (definition.src instanceof MemoryExpression) {
      return { memory: definition.src, idx: definition.idx };
    }
    if (definition.src instanceof RegisterExpression) {
      return this.resolveRegisterLoad(
        definition.src.register.name,
        definition.idx,
        visited,
      );
    }
    return undefined;
  }

  /**
   * Trace a handle through plain copies to an untouched ABI input. A barrier
   * means the register can no longer be assumed to contain its entry value.
   */
  private traceRootOrigin(
    register: string,
    beforeIdx: number,
    visited: Set<string>,
  ): RootOrigin {
    const key = `${register}:${beforeIdx}`;
    if (visited.has(key)) return {};
    visited.add(key);

    const scan = this.previousRegisterDefinition(register, beforeIdx);
    const definition = scan.definition ??
      (scan.blocked
        ? this.stableCopyDefinitionAcrossCalls(register, beforeIdx)
        : undefined);
    if (scan.blocked && !definition) return {};
    if (definition) {
      if (definition.src instanceof MemoryExpression) {
        if (this.isGetEnvOutputLoad(definition.src, definition.idx)) {
          return { interfaceKind: "JNIEnv" };
        }
        return this.traceStoredMemoryOrigin(
          definition.src,
          definition.idx,
          visited,
        );
      }
      if (!(definition.src instanceof RegisterExpression)) return {};
      return this.traceRootOrigin(
        definition.src.register.name,
        definition.idx,
        visited,
      );
    }

    const parameterIndex = functionParameterIndexForRegister(
      this.ctx.currentFunctionParams ?? [],
      register,
      this.ctx.callArgRecovery.archModel(),
    );
    if (parameterIndex < 0) return {};
    return {
      parameterIndex,
      interfaceKind: this.interfaceKindFromType(
        this.ctx.currentFunctionParams?.[parameterIndex]?.type,
      ),
    };
  }

  private previousRegisterDefinition(
    register: string,
    beforeIdx: number,
  ): DefinitionScan {
    const recovery = this.ctx.callArgRecovery;
    let successorAddr = this.ctx.currentInsts[beforeIdx]?.addr;
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (
        inst.opcode === IROpcode.Call || inst.isCall() ||
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.Ret
      ) {
        return { blocked: true };
      }
      // A conditional branch's sequential successor is its explicit
      // fallthrough edge. Definitions immediately before a null/error guard
      // still reach that successor; never cross the non-fallthrough edge or a
      // flattened block gap.
      if (inst.opcode === IROpcode.CJmp) {
        if (successorAddr === undefined || inst.endAddr !== successorAddr) {
          return { blocked: true };
        }
        successorAddr = inst.addr;
        continue;
      }

      const effects = instructionExprs(inst);
      for (let effectIdx = effects.length - 1; effectIdx >= 0; effectIdx--) {
        const effect = effects[effectIdx];
        if (
          !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof RegisterExpression) ||
          !recovery.sameRegister(effect.dst.register.name, register)
        ) {
          continue;
        }
        if (
          !recovery.registerWriteDefines(
            effect.dst.register.name,
            register,
          )
        ) {
          return { blocked: true };
        }
        return {
          definition: { src: effect.src, idx },
          blocked: false,
        };
      }
      successorAddr = inst.addr;
    }
    return { blocked: false };
  }

  /**
   * Compilers keep JNI handles in callee-saved copies across dispatch calls.
   * Follow only a plain copy chain here; calls may be crossed, but control-flow
   * edges and any non-copy definition still terminate the proof.
   */
  private stableCopyDefinitionAcrossCalls(
    register: string,
    beforeIdx: number,
  ): RegisterDefinition | undefined {
    const recovery = this.ctx.callArgRecovery;
    if (
      recovery.getArgumentIndex(register) >= 0 ||
      recovery.isReturnRegister(register) ||
      !recovery.isCalleeSavedRegister(register)
    ) {
      return undefined;
    }
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
        inst.opcode === IROpcode.Ret
      ) {
        return undefined;
      }
      if (inst.opcode === IROpcode.Call || inst.isCall()) continue;
      const effects = instructionExprs(inst);
      for (let effectIdx = effects.length - 1; effectIdx >= 0; effectIdx--) {
        const effect = effects[effectIdx];
        if (
          !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof RegisterExpression) ||
          !recovery.sameRegister(effect.dst.register.name, register)
        ) {
          continue;
        }
        if (
          !recovery.registerWriteDefines(effect.dst.register.name, register) ||
          !(effect.src instanceof RegisterExpression)
        ) {
          return undefined;
        }
        return { src: effect.src, idx };
      }
    }
    return undefined;
  }

  private chooseInterfaceKind(
    root: RootOrigin,
  ): JNIInterfaceKind | undefined {
    if (root.interfaceKind) return root.interfaceKind;

    const normalizedName = normalizeJNIName(
      this.ctx.currentFunctionName ?? "",
    );
    const lifecycle = /(?:^|\.)JNI_On(?:Load|Unload)$/.test(normalizedName);
    if (lifecycle) {
      if (root.parameterIndex === 0) return "JavaVM";
      return undefined;
    }

    // Exported native methods and r2's `jni.<method>.<descriptor-hash>` flags
    // receive JNIEnv as their first implicit input.
    if (
      isJNIExportName(normalizedName) ||
      /(?:^|\.)jni\./i.test(normalizedName)
    ) {
      return root.parameterIndex === 0 ? "JNIEnv" : undefined;
    }
    return undefined;
  }

  /**
   * Prove that a memory-loaded handle is the exact `JNIEnv *` out-value
   * written by an earlier `JavaVM.GetEnv(vm, &env, version)` call. Merely
   * seeing some prior GetEnv call is insufficient: a function may dispatch
   * through unrelated C++ vtables afterwards.
   */
  private isGetEnvOutputLoad(
    load: MemoryExpression,
    beforeIdx: number,
  ): boolean {
    const loadedAddress = this.memoryAddressKey(load);
    if (!loadedAddress) return false;
    const argRegisters = this.ctx.callArgRecovery.getArgRegisters();
    const outputRegister = argRegisters[1];
    if (!outputRegister) return false;

    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (
        normalizeJNIName(String((inst as any).callTarget || "")) !==
          "JavaVM.GetEnv"
      ) {
        continue;
      }
      const scan = this.previousRegisterDefinition(outputRegister, idx);
      const outputAddress = scan.definition
        ? this.expressionAddressKey(scan.definition.src)
        : undefined;
      if (
        outputAddress && this.sameAddress(loadedAddress, outputAddress) &&
        !this.memoryWrittenBetween(loadedAddress, idx, beforeIdx)
      ) {
        return true;
      }
    }
    return false;
  }

  private memoryAddressKey(load: MemoryExpression): AddressKey | undefined {
    const ref = load.memref;
    if (!ref.base || ref.index) return undefined;
    return {
      base: this.ctx.callArgRecovery.archModel().canonicalRegister(
        ref.base.name,
      ) ?? ref.base.name,
      offset: Number(ref.offset) || 0,
    };
  }

  private expressionAddressKey(expr: IRExpression): AddressKey | undefined {
    if (expr instanceof RegisterExpression) {
      return {
        base: this.ctx.callArgRecovery.archModel().canonicalRegister(
          expr.register.name,
        ) ?? expr.register.name,
        offset: 0,
      };
    }
    if (!(expr instanceof BinaryOpExpression)) return undefined;
    const left = this.expressionAddressKey(expr.left);
    const right = expr.right instanceof ConstantExpression
      ? Number(expr.right.constant.value)
      : undefined;
    if (!left || right === undefined || !Number.isSafeInteger(right)) {
      return undefined;
    }
    if (expr.op === "+") {
      return { base: left.base, offset: left.offset + right };
    }
    if (expr.op === "-") {
      return { base: left.base, offset: left.offset - right };
    }
    return undefined;
  }

  private sameAddress(left: AddressKey, right: AddressKey): boolean {
    return left.base === right.base && left.offset === right.offset;
  }

  private memoryWrittenBetween(
    address: AddressKey,
    afterIdx: number,
    beforeIdx: number,
  ): boolean {
    for (let idx = afterIdx + 1; idx < beforeIdx; idx++) {
      for (const effect of instructionExprs(this.ctx.currentInsts[idx])) {
        if (
          effect instanceof AssignExpression &&
          effect.dst instanceof MemoryExpression
        ) {
          const written = this.memoryAddressKey(effect.dst);
          if (written && this.sameAddress(address, written)) return true;
        }
      }
    }
    return false;
  }

  /** Follow a stable stack/local spill back to the value stored into it. */
  private traceStoredMemoryOrigin(
    load: MemoryExpression,
    beforeIdx: number,
    visited: Set<string>,
  ): RootOrigin {
    const address = this.memoryAddressKey(load);
    if (
      !address || !load.memref.base ||
      !this.ctx.callArgRecovery.archModel().isStackBase(load.memref.base.name)
    ) {
      return {};
    }
    for (let idx = beforeIdx - 1; idx >= 0; idx--) {
      const inst = this.ctx.currentInsts[idx];
      if (
        inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
        inst.opcode === IROpcode.Ret
      ) {
        return {};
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
        const written = this.memoryAddressKey(effect.dst);
        if (!written || !this.sameAddress(address, written)) continue;
        if (!(effect.src instanceof RegisterExpression)) return {};
        return this.traceRootOrigin(
          effect.src.register.name,
          idx,
          visited,
        );
      }
    }
    return {};
  }

  private interfaceKindFromType(type: unknown): JNIInterfaceKind | undefined {
    const names: string[] = [];
    const seen = new Set<unknown>();
    let current = type;
    while (current !== undefined && current !== null && !seen.has(current)) {
      seen.add(current);
      if (typeof current === "string") {
        names.push(current);
        break;
      }
      if (typeof current !== "object") break;
      const candidate = current as {
        name?: unknown;
        underlyingType?: unknown;
        to?: unknown;
      };
      if (typeof candidate.name === "string") names.push(candidate.name);
      current = candidate.underlyingType ?? candidate.to;
    }

    const spelling = names.join(" ");
    const env = /(?:^|\W)(?:_?JNIEnv|JNINativeInterface)(?:$|\W)/i.test(
      spelling,
    );
    const vm = /(?:^|\W)(?:_?JavaVM|JNIInvokeInterface)(?:$|\W)/i.test(
      spelling,
    );
    if (env === vm) return undefined;
    return env ? "JNIEnv" : "JavaVM";
  }
}
