// src/analysis/structurer/CallArgRecovery.ts
// Extracted from Structurer.ts - handles recovery of function call arguments

import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import {
  AddrRange,
  AstKind,
  ConstExpr,
  type ExprNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import type { CRecompilePass } from "../analysis/CRecompilePass.ts";
import { isLeaMnemonic } from "../arch/Instructions.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";

export interface RegisterArgRecoveryOptions {
  /** Per-call ABI storage candidates, independent of the current function's inputs. */
  candidateRegisters?: readonly string[];
  /** Stop once this many leading ABI argument registers have values. */
  minimumArgs?: number;
  /** Caller-saved argument values cannot be sourced from before another call. */
  stopAtCall?: boolean;
  /** ABI registers that belong to this call, including intentional gaps. */
  requiredRegisters?: string[];
}

/**
 * Handles recovery of function call arguments by analyzing register and stack assignments.
 */
export class CallArgRecovery {
  recompile?: CRecompilePass;
  private log = new Logger("CallArgRecovery");
  private cachedArgRegs: string[] | null = null;
  private r2?: Radare2Interface;
  private arch: ArchModel;
  private loggedArchDiagnostics = false;

  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
    this.arch = ArchModel.fromRadare2(r2);
  }

  /** The register-profile backed architecture model shared with helpers. */
  archModel(): ArchModel {
    return this.arch;
  }

  /**
   * Get the argument registers for the current architecture
   */
  getArgRegisters(): string[] {
    if (this.cachedArgRegs) return this.cachedArgRegs;
    this.cachedArgRegs = this.arch.getArgumentRegisters();
    this.logArchDiagnostics();
    return this.cachedArgRegs;
  }

  getArgumentIndex(regName: string): number {
    return this.arch.argumentIndex(regName);
  }

  isReturnRegister(regName: string | undefined): boolean {
    return this.arch.isReturnRegister(regName);
  }

  isCalleeSavedRegister(regName: string | undefined): boolean {
    return this.arch.isCalleeSavedRegister(regName);
  }

  isPrimaryReturnRegister(regName: string | undefined): boolean {
    return this.arch.isPrimaryReturnRegister(regName);
  }

  returnValueRegisters(): string[] {
    return this.arch.returnValueRegisters();
  }

  isStackPointer(regName: string | undefined): boolean {
    return this.arch.isStackPointer(regName);
  }

  isProgramCounter(regName: string | undefined): boolean {
    return this.arch.isProgramCounter(regName);
  }

  isFlagRegister(regName: string | undefined): boolean {
    return this.arch.isFlagRegister(regName);
  }

  pointerSizeForRegister(regName: string | undefined): number {
    return this.arch.pointerSizeForRegister(regName);
  }

  sameRegister(left: string | undefined, right: string | undefined): boolean {
    return this.arch.sameRegister(left, right);
  }

  registerWriteDefines(
    written: string | undefined,
    read: string | undefined,
  ): boolean {
    return this.arch.registerWriteDefines(written, read);
  }

  usesStackArguments(): boolean {
    return this.arch.usesStackArguments();
  }

  /**
   * Check if we have found at least N arguments in order
   */
  haveAtLeastNArgs(
    found: Map<string, ExprNode>,
    order: string[],
    n: number,
  ): boolean {
    let count = 0;
    for (const r of order) {
      if (this.getFoundRegister(found, r) !== undefined) count++;
      else break;
      if (count >= n) return true;
    }
    return false;
  }

  /**
   * Recover call arguments for i386/x86 by scanning stack stores
   */
  recoverStackStoreArgs(
    insts: IRInstruction[],
    callIdx: number,
    mapExprFn: (expr: IRExpression, suppressString?: boolean) => ExprNode,
    mapOperandFn: (op: IROperand, suppressString?: boolean) => ExprNode,
  ): { args: ExprNode[]; consumedAddrs: number[] } {
    const stores = new Map<number, { mapped: ExprNode; addr: number }>();
    let stackBase: string | undefined;
    const paramTypes = this.calleeParamTypes(insts[callIdx]);

    for (let k = callIdx - 1; k >= Math.max(0, callIdx - 100); k--) {
      try {
        const pi = insts[k];
        if (!pi) break;
        if (
          pi.opcode === IROpcode.Call || pi.isCall() ||
          pi.opcode === IROpcode.CJmp || pi.opcode === IROpcode.Jmp
        ) {
          break;
        }

        const store = this.stackStoreOperands(pi);
        if (!store) continue;

        const { memref: mr, src } = store;
        if (!mr.base || mr.base.name === undefined) continue;
        const bname = String(mr.base.name).toLowerCase();
        if (!this.isStackArgumentBase(bname)) continue;
        stackBase ??= mr.base.name;
        const off = Number(mr.offset) || 0;
        if (off < 0 || stores.has(off)) continue;

        const slot = this.pointerSizeForRegister(bname);
        const argIdx = Math.floor(off / slot);
        const mapped = this.mapStackStoreSource(
          src,
          insts,
          k,
          mapExprFn,
          mapOperandFn,
          this.paramMayBePointer(paramTypes, argIdx),
          this.wantsStringLiteral(paramTypes, argIdx, insts[callIdx]),
        );
        if (mapped !== undefined) {
          stores.set(off, { mapped, addr: pi.addr });
        }
      } catch (e) {
        this.log.debug("suppressed: " + e);
      }
    }

    const args: ExprNode[] = [];
    const consumedAddrs: number[] = [];
    const slotSize = this.pointerSizeForRegister(stackBase);
    for (let off = 0; stores.has(off); off += slotSize) {
      const store = stores.get(off)!;
      args.push(store.mapped);
      consumedAddrs.push(store.addr);
    }
    return { args, consumedAddrs };
  }

  /**
   * Recover cdecl/stdcall arguments passed with `push` instructions (the
   * MSVC i386 idiom; gcc prefers `mov [esp+off], v`). The push nearest the
   * call is the leftmost argument. A caller-side `add esp, N` cleanup after
   * the call caps the argument count; without one the scan still stops at
   * the first non-push barrier such as another call.
   */
  recoverPushedArgs(
    insts: IRInstruction[],
    callIdx: number,
    mapExprFn: (expr: IRExpression, suppressString?: boolean) => ExprNode,
    mapOperandFn: (op: IROperand, suppressString?: boolean) => ExprNode,
  ): { args: ExprNode[]; consumedAddrs: number[] } {
    const slotSize = this.arch.stackSlotSize();
    let maxArgs = Number.POSITIVE_INFINITY;
    const cleanup = insts[callIdx + 1];
    if (cleanup?.expr instanceof AssignExpression) {
      const dst = cleanup.expr.dst;
      const src = cleanup.expr.src;
      if (
        dst instanceof RegisterExpression &&
        this.arch.isStackPointer(dst.register.name) &&
        src instanceof BinaryOpExpression &&
        src.op === BinaryOperator.Add &&
        src.right instanceof ConstantExpression &&
        typeof src.right.constant.value === "number"
      ) {
        maxArgs = Math.floor(src.right.constant.value / slotSize);
      }
    }
    if (maxArgs <= 0) return { args: [], consumedAddrs: [] };

    const paramTypes = this.calleeParamTypes(insts[callIdx]);
    const args: ExprNode[] = [];
    const consumedAddrs: number[] = [];
    for (let k = callIdx - 1; k >= Math.max(0, callIdx - 40); k--) {
      const pi = insts[k];
      if (!pi) break;
      if (
        pi.opcode === IROpcode.Call || pi.isCall() ||
        pi.opcode === IROpcode.CJmp || pi.opcode === IROpcode.Jmp ||
        pi.opcode === IROpcode.Ret
      ) {
        break;
      }
      if (String((pi as any).mnemonic || "").toLowerCase() !== "push") {
        // Argument pushes are contiguous after the frame is established; a
        // non-push stack-pointer adjustment (sub/and esp) marks prologue or
        // spill territory, where a push is a register save, not an argument.
        const adjustsStack = instructionExprs(pi).some((effect) =>
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          this.arch.isStackPointer(effect.dst.register.name)
        );
        if (adjustsStack) break;
        continue;
      }
      const store = instructionExprs(pi).find((effect) =>
        effect instanceof AssignExpression &&
        effect.dst instanceof MemoryExpression
      ) as AssignExpression | undefined;
      if (!store) break;
      // `push ebp` at function entry saves the frame pointer; it and
      // anything before it are prologue, not arguments.
      if (
        store.src instanceof RegisterExpression &&
        this.arch.isFramePointer(store.src.register.name)
      ) {
        break;
      }
      const mapped = this.mapStackStoreSource(
        store.src,
        insts,
        k,
        mapExprFn,
        mapOperandFn,
        this.paramMayBePointer(paramTypes, args.length),
        this.wantsStringLiteral(paramTypes, args.length, insts[callIdx]),
      );
      if (mapped === undefined) break;
      args.push(mapped);
      consumedAddrs.push(pi.addr);
      if (args.length >= maxArgs) break;
    }
    return { args, consumedAddrs };
  }

  private stackStoreOperands(
    inst: IRInstruction,
  ): { memref: IRMemoryRef; src: IRExpression | IROperand } | undefined {
    if (inst.expr instanceof AssignExpression) {
      const dst = inst.expr.dst;
      if (dst instanceof MemoryExpression) {
        return { memref: dst.memref, src: inst.expr.src };
      }
    }

    const operands = inst.operands || [];
    if ((inst as any).opType !== "store" || operands.length < 2) {
      return undefined;
    }

    const memIndex = operands.findIndex((op) => op instanceof IRMemoryRef);
    if (memIndex < 0) return undefined;
    return {
      memref: operands[memIndex] as IRMemoryRef,
      src: operands[memIndex === 0 ? 1 : 0],
    };
  }

  private isStackArgumentBase(base: string): boolean {
    return this.arch.isStackPointer(base);
  }

  private mapStackStoreSource(
    src: IRExpression | IROperand,
    insts: IRInstruction[],
    storeIdx: number,
    mapExprFn: (expr: IRExpression, suppressString?: boolean) => ExprNode,
    mapOperandFn: (op: IROperand, suppressString?: boolean) => ExprNode,
    mayBePointer = true,
    wantString = true,
  ): ExprNode | undefined {
    try {
      if (src instanceof ConstantExpression) {
        const resolved = mayBePointer
          ? this.mapConstantAddress(src.constant, wantString)
          : undefined;
        return resolved ?? mapExprFn(src, !wantString);
      }
      if (src instanceof IRConstant) {
        const resolved = mayBePointer
          ? this.mapConstantAddress(src, wantString)
          : undefined;
        if (resolved) return resolved;
        return mapExprFn(new ConstantExpression(src), !wantString);
      }

      const name = src instanceof RegisterExpression
        ? src.register.name
        : src instanceof IRRegister
        ? src.name
        : undefined;
      if (typeof name === "string" && name.startsWith("str.")) {
        return new VarRefExpr([0, 0], name);
      }
      if (typeof name === "string") {
        const resolved = this.resolveRegisterStoreSource(
          name,
          insts,
          storeIdx,
          mapExprFn,
          mapOperandFn,
        );
        if (resolved !== undefined) return resolved;
      }
      if (src instanceof RegisterExpression) return mapExprFn(src);
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
    return undefined;
  }

  private resolveRegisterStoreSource(
    regName: string,
    insts: IRInstruction[],
    beforeIdx: number,
    mapExprFn: (expr: IRExpression) => ExprNode,
    mapOperandFn: (op: IROperand) => ExprNode,
  ): ExprNode | undefined {
    for (let k = beforeIdx - 1; k >= Math.max(0, beforeIdx - 100); k--) {
      const inst = insts[k];
      if (
        inst.opcode === IROpcode.Call || inst.isCall() ||
        inst.opcode === IROpcode.CJmp || inst.opcode === IROpcode.Jmp
      ) {
        break;
      }
      if (!(inst.expr instanceof AssignExpression)) continue;
      const dst = inst.expr.dst;
      if (
        !(dst instanceof RegisterExpression) ||
        !this.sameRegister(dst.register.name, regName)
      ) {
        continue;
      }

      if (
        isLeaMnemonic((inst as any).mnemonic || "") &&
        !(inst.expr.src instanceof ConstantExpression)
      ) {
        const memory = inst.operands?.find((op) => op instanceof IRMemoryRef);
        if (memory instanceof IRMemoryRef) {
          const mapped = mapOperandFn(memory);
          if (mapped instanceof MemExpr) return mapped.expr;
          return new UnaryExpr(
            [inst.addr, inst.endAddr],
            UnaryOperator.AddressOf,
            mapped,
          );
        }
      }

      if (inst.expr.src instanceof RegisterExpression) {
        const next = inst.expr.src.register.name;
        if (!this.sameRegister(next, regName)) {
          return this.resolveRegisterStoreSource(
            next,
            insts,
            k,
            mapExprFn,
            mapOperandFn,
          );
        }
      }
      return mapExprFn(inst.expr.src);
    }
    return undefined;
  }

  private mapConstantAddress(
    src: IRConstant,
    wantString = true,
  ): ExprNode | undefined {
    const value = Number(src.value);
    if (!Number.isFinite(value)) return undefined;

    // A non-char pointer parameter wants the pointer symbol, not the decoded
    // string content (see paramWantsStringLiteral).
    if (wantString) {
      const cfString = this.r2?.getCFStringAt?.(value);
      if (cfString !== undefined) {
        const literal = new ConstExpr([0, 0], cfString);
        literal.literalKind = "cfstring";
        return literal;
      }

      // getStringAt validates printability and section itself.
      const stringAt = (this.r2 as any)?.getStringAt?.(value);
      if (typeof stringAt?.string === "string") {
        return new ConstExpr([0, 0], stringAt.string);
      }
    }

    // Preserve the flag when clients expose a named string address but do
    // not provide readable contents (or the parameter wants the pointer).
    const name = (this.r2 as any)?.getNameAt?.(value);
    return typeof name === "string" && name.startsWith("str.")
      ? new VarRefExpr([0, 0], name)
      : undefined;
  }

  /** Public view of the callee parameter types for a call instruction. */
  callableParamTypes(
    callInst: IRInstruction | undefined,
  ): (string | undefined)[] | undefined {
    return this.calleeParamTypes(callInst);
  }

  /** Public predicate: does this parameter render a string address as a literal? */
  wantsStringLiteral(
    types: (string | undefined)[] | undefined,
    idx: number,
    call?: IRInstruction,
  ): boolean {
    if (idx === 1 && call && this.recompile?.byteCopies.has(call)) return true;
    return this.paramWantsStringLiteral(types, idx);
  }

  /** Parameter types of the called function (`afcfj`), when known. */
  /**
   * True when radare2 knows the callee's signature and it takes no
   * arguments (`void __stack_chk_fail(void)`); an unknown callee also
   * reports an empty argument list, but without a return type.
   */
  calleeTakesNoArguments(callInst: IRInstruction | undefined): boolean {
    if (callInst?.callSummary?.variadic) return false;
    const sig = this.calleeSignature(callInst);
    return !!sig && typeof sig.return === "string" &&
      Array.isArray(sig.args) && sig.args.length === 0;
  }

  private calleeSignature(callInst: IRInstruction | undefined): any {
    if (!callInst) return undefined;
    const target = (callInst as any).callTarget;
    if (typeof target === "string" && target) {
      const signature = this.r2?.getCallableSignature?.(
        target,
        (callInst as any).callTargetAddr,
      );
      if (signature) return signature;
    }
    const displayOperands = (callInst as any).displayOperands;
    const operand = Array.isArray(displayOperands) && displayOperands.length > 0
      ? displayOperands[0]
      : callInst.operands?.[0];
    if (!operand) return undefined;
    const name = operand.toString?.() ?? String(operand);
    return name ? (this.r2 as any)?.getCallableSignature?.(name) : undefined;
  }

  private calleeParamTypes(
    callInst: IRInstruction | undefined,
  ): (string | undefined)[] | undefined {
    const sig = this.calleeSignature(callInst);
    if (!sig || !Array.isArray(sig.args) || sig.args.length === 0) {
      return undefined;
    }
    return sig.args.map((a: any) =>
      typeof a?.type === "string" ? a.type : undefined
    );
  }

  /**
   * How many fixed parameters the callee declares, excluding a variadic
   * `...` slot; undefined when the signature is unknown.
   */
  calleeFixedArity(callInst: IRInstruction | undefined): number | undefined {
    const sig = this.calleeSignature(callInst);
    if (!sig || !Array.isArray(sig.args)) return undefined;
    const variadic = sig.args.findIndex(isVariadicParameter);
    return variadic >= 0 ? variadic : sig.args.length;
  }

  /**
   * Whether the parameter at the given index may hold a pointer. Unknown
   * signatures, unknown types and varargs slots stay permissive; a scalar
   * type like `int` forbids rendering the argument as a string address.
   */
  private paramMayBePointer(
    types: (string | undefined)[] | undefined,
    idx: number,
  ): boolean {
    if (!types) return true;
    const t = idx < types.length ? types[idx] : types[types.length - 1];
    if (t === undefined || t === "" || t === "...") return true;
    if (t.includes("*") || t.includes("[")) return true;
    return false;
  }

  /**
   * Whether a string address consumed at this parameter should render as a
   * string literal. Char pointers (`const char *`, `char *`, `wchar_t *`) and
   * unknown/varargs slots do; a non-char pointer (`void *`, `int *`, …) wants
   * the pointer itself, so `free("foo")` becomes `free(str.foo)`.
   */
  private paramWantsStringLiteral(
    types: (string | undefined)[] | undefined,
    idx: number,
  ): boolean {
    if (!types) return true;
    const t = idx < types.length ? types[idx] : types[types.length - 1];
    if (t === undefined || t === "" || t === "...") return true;
    if (!t.includes("*") && !t.includes("[")) return true;
    return /\bchar\b/.test(t);
  }

  /**
   * True when a jump originating BEFORE the definition lands strictly
   * between the definition and the call: a second path reaches the call
   * without passing the definition, so folding its value would pick one
   * arm of a merged (phi) argument. Sources at or after the definition
   * (loop back edges, in-span skips) don't count.
   */
  private defHasMergeBeforeCall(
    insts: IRInstruction[],
    defIdx: number,
    callIdx: number,
  ): boolean {
    const defAddr = insts[defIdx].addr;
    const callAddr = insts[callIdx].addr;
    for (let k = 0; k < defIdx; k++) {
      const target = (insts[k] as any).jump;
      if (
        typeof target === "number" && target > defAddr && target <= callAddr
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Recover call arguments by scanning backward for register assignments
   */
  recoverRegisterArgs(
    insts: IRInstruction[],
    callIdx: number,
    mapExprFn: (expr: IRExpression, suppressString?: boolean) => ExprNode,
    mapOperandFn: (op: IROperand, suppressString?: boolean) => ExprNode,
    options: RegisterArgRecoveryOptions = {},
  ): Map<string, ExprNode> {
    const argRegNames = [
      ...(options.candidateRegisters ?? this.getArgRegisters()),
    ];
    const argumentIndex = (name: string): number =>
      argRegNames.findIndex((candidate) => this.sameRegister(candidate, name));
    const recoveryOrder = options.requiredRegisters ?? argRegNames;
    const minimumArgs = Math.max(1, options.minimumArgs ?? 2);
    const limit = 500;
    const found = new Map<string, ExprNode>();
    const selectedByMove: string[] = [];
    const paramTypes = this.calleeParamTypes(insts[callIdx]);
    // A non-char pointer parameter (`void *`, `int *`, …) wants the pointer,
    // not the decoded string, so a folded string address renders as `str.foo`.
    const suppressStringFor = (rname: string): boolean =>
      paramTypes !== undefined &&
      !this.wantsStringLiteral(
        paramTypes,
        argumentIndex(rname),
        insts[callIdx],
      );

    scan: for (let j = callIdx - 1; j >= 0 && j >= callIdx - limit; j--) {
      const prev = insts[j];
      if (instructionHasStateBarrier(prev)) break;
      if (
        options.stopAtCall &&
        (prev.opcode === IROpcode.Call || prev.isCall())
      ) {
        break;
      }
      if (prev.opcode === IROpcode.Cmov) {
        // The conditional move is this register's last definition; an
        // older plain definition behind it is only one arm. Leave the slot
        // to the conditional-move recovery.
        const target = (prev.operands?.[0] as any)?.name;
        if (
          typeof target === "string" && argumentIndex(target) >= 0 &&
          this.getFoundRegister(found, target) === undefined
        ) {
          selectedByMove.push(target);
        }
        continue;
      }

      for (const effect of instructionExprs(prev).slice().reverse()) {
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        const src = effect.src;
        if (dst instanceof RegisterExpression) {
          const rname = dst.register.name;
          if (
            argumentIndex(rname) >= 0 &&
            this.getFoundRegister(found, rname) === undefined &&
            !selectedByMove.some((moved) => this.sameRegister(moved, rname))
          ) {
            const suppressString = suppressStringFor(rname);
            if (this.defHasMergeBeforeCall(insts, j, callIdx)) {
              // Another path joins between this definition and the call
              // (compiler merged the call of several branch arms), so the
              // value is path-dependent: keep the register reference and
              // let the per-path assignments carry the values.
              found.set(rname, mapOperandFn(dst.register));
            } else if (
              // Special-case x86-64 'lea rdi, str.X'. A rip-relative lea
              // already lifted to the absolute address; the raw operand
              // would only re-read the program counter.
              isLeaMnemonic((prev as any).mnemonic || "") &&
              !(src instanceof ConstantExpression) &&
              prev.operands &&
              prev.operands.length >= 2
            ) {
              const address = prev.operands[1];
              // A memory operand on LEA names an address, not a load.
              const stack = this.recompile?.stackObjects.has(src);
              found.set(
                rname,
                stack
                  ? mapExprFn(src, suppressString)
                  : mapOperandFn(address, suppressString),
              );
            } else if (this.readsRedefinedBefore(src, insts, j, callIdx)) {
              // The definition reads a register rewritten before the call
              // (`add x0, x1, 0x68; add x1, x8, 0x68; bl strcoll`): inlined
              // here it would read the NEW value. Keep the register; the
              // assignment statement carries the value at its own program
              // point and temporary folding substitutes it.
              found.set(rname, mapOperandFn(dst.register));
            } else {
              found.set(rname, mapExprFn(src, suppressString));
            }
            if (this.haveAtLeastNArgs(found, recoveryOrder, minimumArgs)) {
              break scan;
            }
          }
        }
      }

      // Handle operands-based assignments
      if (
        (!prev.expr || !(prev.expr instanceof AssignExpression)) &&
        prev.operands &&
        prev.operands.length >= 2 &&
        prev.opcode === IROpcode.Assign
      ) {
        const dstOp = prev.operands[0];
        const srcOp = prev.operands[1];
        if (
          dstOp &&
          (dstOp as any).name &&
          argumentIndex((dstOp as any).name) >= 0 &&
          this.getFoundRegister(found, (dstOp as any).name) === undefined
        ) {
          found.set(
            (dstOp as any).name,
            mapOperandFn(srcOp, suppressStringFor((dstOp as any).name)),
          );
          if (this.haveAtLeastNArgs(found, recoveryOrder, minimumArgs)) break;
        }
      }
    }

    return found;
  }

  /**
   * Build ordered argument list from found register mappings
   */
  buildArgList(
    found: Map<string, ExprNode>,
    argRegNames = this.getArgRegisters(),
  ): ExprNode[] {
    const args: ExprNode[] = [];

    for (const r of argRegNames) {
      const value = this.getFoundRegister(found, r);
      if (value === undefined) break;
      args.push(value);
    }

    return args;
  }

  /** General-purpose registers an IR expression reads. */
  private registerReads(expr: unknown, out = new Set<string>()): Set<string> {
    if (expr instanceof RegisterExpression) {
      if (this.arch.isGeneralPurposeRegister(expr.register.name)) {
        out.add(expr.register.name);
      }
    } else if (expr instanceof BinaryOpExpression) {
      this.registerReads(expr.left, out);
      this.registerReads(expr.right, out);
    } else if (expr instanceof UnaryOpExpression) {
      this.registerReads(expr.operand, out);
    } else if (expr instanceof MemoryExpression) {
      for (const reg of [expr.memref.base, expr.memref.index]) {
        if (reg && this.arch.isGeneralPurposeRegister(reg.name)) {
          out.add(reg.name);
        }
      }
    }
    return out;
  }

  /**
   * True when a register read by the definition at `defIdx` is assigned
   * again before `callIdx`, so the definition's value cannot be re-evaluated
   * at the call.
   */
  private readsRedefinedBefore(
    src: unknown,
    insts: IRInstruction[],
    defIdx: number,
    callIdx: number,
  ): boolean {
    const reads = this.registerReads(src);
    if (reads.size === 0) return false;
    // An in-place operation already overwrites its own input. Inlining the
    // expression as well as keeping that assignment would apply it twice.
    const first = src instanceof BinaryOpExpression ? defIdx : defIdx + 1;
    for (let k = first; k < callIdx; k++) {
      for (const effect of instructionExprs(insts[k])) {
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (!(dst instanceof RegisterExpression)) continue;
        for (const name of reads) {
          if (this.sameRegister(dst.register.name, name)) return true;
        }
      }
    }
    return false;
  }

  private getFoundRegister(
    found: Map<string, ExprNode>,
    regName: string,
  ): ExprNode | undefined {
    if (found.has(regName)) return found.get(regName);
    for (const [candidate, value] of found.entries()) {
      if (this.arch.sameRegister(candidate, regName)) return value;
    }
    return undefined;
  }

  private isArgumentRegister(regName: string): boolean {
    return this.arch.argumentIndex(regName) >= 0;
  }

  private logArchDiagnostics(): void {
    if (this.loggedArchDiagnostics) return;
    this.loggedArchDiagnostics = true;

    for (const diagnostic of this.arch.getDiagnostics()) {
      this.log.warn(diagnostic);
    }
  }
}
