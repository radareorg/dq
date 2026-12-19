import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  type IROperand,
  MemoryExpression,
  operandLiteral,
  operandName,
  RegisterExpression,
  storeReference,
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
import { hasDynamicStackStore, OutgoingStackSlots } from "./StackSlot.ts";
import { isVariadicParameter } from "../analysis/FunctionAttributes.ts";
import type { CRecompilePass } from "../analysis/CRecompilePass.ts";
import { addressOperand, isLeaMnemonic } from "../arch/Instructions.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";

/** Shared inputs for a call's register and outgoing stack scans. */
export interface ArgumentScan {
  insts: IRInstruction[];
  callIdx: number;
  paramTypes?: (string | undefined)[];
  mapExpr(expr: IRExpression, suppressString?: boolean): ExprNode;
  mapOperand(op: IROperand, suppressString?: boolean): ExprNode;
}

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
  /** Stack writes and adjustments still observed after argument or constant recovery. */
  readonly retainedStackEffects = new Set<number>();

  constructor(r2?: Radare2Interface, arch = ArchModel.fromRadare2(r2)) {
    this.r2 = r2;
    this.arch = arch;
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

  usesStackArguments(call?: IRInstruction): boolean {
    // Explicit register inputs take precedence over a stack-based caller.
    // Additional variadic spills are recovered independently.
    return !call?.callStorage?.argumentRegisters.length &&
      this.arch.usesStackArguments();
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
   * Recover the contiguous outgoing argument slots nearest the call.
   */
  recoverStackStoreArgs(
    scan: ArgumentScan,
  ): { args: ExprNode[]; consumedAddrs: number[] } {
    const { insts, callIdx } = scan;
    const stores = new Map<number, { mapped: ExprNode; addr: number }>();
    const slots = new OutgoingStackSlots(this.arch, this.retainedStackEffects);

    for (let k = callIdx - 1; k >= Math.max(0, callIdx - 100); k--) {
      try {
        const pi = insts[k];
        if (!pi) break;
        const effects = slots.effects(pi);
        if (!effects || effects.length > 1) break;
        const store = effects[0];
        if (!(store instanceof AssignExpression)) continue;
        const mr = storeReference(pi, store);
        if (!mr) continue;
        if (
          !hasFixedBaseOffset(mr) || !this.arch.isStackPointer(mr.base.name)
        ) break;
        if (!slots.accept(pi, mr)) continue;
        const off = mr.offset;
        const argIdx = off / slots.stride;
        const mapped = this.mapStackStoreSource(scan, store.src, k, argIdx);
        if (mapped !== undefined) {
          stores.set(off, { mapped, addr: pi.addr });
        }
      } catch (e) {
        this.log.debug("suppressed: " + e);
      }
    }

    const args: ExprNode[] = [];
    const consumedAddrs: number[] = [];
    for (let off = 0; stores.has(off); off += slots.stride) {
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
    scan: ArgumentScan,
  ): { args: ExprNode[]; consumedAddrs: number[] } {
    const { insts, callIdx } = scan;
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
      if (
        hasDynamicStackStore(pi, (base) => this.arch.isStackPointer(base.name))
      ) {
        break;
      }
      if (String(pi.mnemonic || "").toLowerCase() !== "push") {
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
      const mapped = this.mapStackStoreSource(scan, store.src, k, args.length);
      if (mapped === undefined) break;
      args.push(mapped);
      consumedAddrs.push(pi.addr);
      if (args.length >= maxArgs) break;
    }
    return { args, consumedAddrs };
  }

  private mapStackStoreSource(
    scan: ArgumentScan,
    src: IRExpression,
    storeIdx: number,
    argIdx: number,
  ): ExprNode | undefined {
    try {
      if (src instanceof ConstantExpression) {
        const { insts, callIdx, paramTypes } = scan;
        const mayBePointer = this.paramMayBePointer(paramTypes?.[argIdx]);
        const wantString = this.wantsStringLiteral(
          paramTypes,
          argIdx,
          insts[callIdx],
        );
        const resolved = mayBePointer
          ? this.mapConstantAddress(src.constant, wantString)
          : undefined;
        return resolved ?? scan.mapExpr(src, !wantString);
      }
      if (!(src instanceof RegisterExpression)) return;
      const name = src.register.name;
      if (name.startsWith("str.")) {
        return new VarRefExpr([0, 0], name);
      }
      return this.resolveRegisterStoreSource(scan, name, storeIdx) ??
        scan.mapExpr(src);
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
    return undefined;
  }

  private resolveRegisterStoreSource(
    scan: ArgumentScan,
    regName: string,
    beforeIdx: number,
  ): ExprNode | undefined {
    for (let k = beforeIdx - 1; k >= Math.max(0, beforeIdx - 100); k--) {
      const inst = scan.insts[k];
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

      const address = addressOperand(inst);
      if (address && !(inst.expr.src instanceof ConstantExpression)) {
        const mapped = scan.mapOperand(address);
        if (mapped instanceof MemExpr) return mapped.expr;
        return new UnaryExpr(
          [inst.addr, inst.endAddr],
          UnaryOperator.AddressOf,
          mapped,
        );
      }

      if (inst.expr.src instanceof RegisterExpression) {
        const next = inst.expr.src.register.name;
        if (!this.sameRegister(next, regName)) {
          return this.resolveRegisterStoreSource(scan, next, k);
        }
      }
      return scan.mapExpr(inst.expr.src);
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
    // string content.
    if (wantString) {
      const cfString = this.r2?.getCFStringAt?.(value);
      if (cfString !== undefined) {
        const literal = new ConstExpr([0, 0], cfString);
        literal.literalKind = "cfstring";
        return literal;
      }

      // getStringAt validates printability and section itself.
      const stringAt = this.r2?.getStringAt?.(value);
      if (typeof stringAt?.string === "string") {
        return new ConstExpr([0, 0], stringAt.string);
      }
    }

    // Preserve the flag when clients expose a named string address but do
    // not provide readable contents (or the parameter wants the pointer).
    const name = this.r2?.getNameAt?.(value);
    return typeof name === "string" && name.startsWith("str.")
      ? new VarRefExpr([0, 0], name)
      : undefined;
  }

  /** One slot per fixed parameter. An empty list without a return type
   * is also how afcfj reports an unknown callee. */
  callParameters(call: IRInstruction) {
    if (!this.r2?.getCallableSignature) return;
    const { callTarget: target, callTargetAddr: address } = call;
    let sig = target
      ? this.r2.getCallableSignature(target, address)
      : undefined;
    if (!sig) {
      const operand = call.displayOperands?.[0] ?? call.operands[0];
      const name =
        address !== undefined && operandLiteral(operand) !== undefined
          ? ""
          : operand?.toString() ?? "";
      if (target && name === target) return;
      if (!name && (target || address === undefined)) return;
      sig = this.r2.getCallableSignature(name, address);
    }
    if (!sig?.args) return;
    if (!sig.args.length && typeof (sig.return ?? sig.ret) !== "string") return;

    const types: (string | undefined)[] = [];
    for (const arg of sig.args) {
      if (isVariadicParameter(arg)) break;
      types.push(typeof arg.type === "string" ? arg.type : undefined);
    }
    return {
      types,
      takesNoArguments: !sig.args.length && !call.callSummary?.variadic,
    };
  }

  private paramMayBePointer(type?: string): boolean {
    return !type || type.includes("*") || type.includes("[");
  }

  /** Preserve the address for non-character pointers such as free(str.foo).
   * Unknown parameters and variadic tails allow literal strings. */
  wantsStringLiteral(
    types: (string | undefined)[] | undefined,
    idx: number,
    call?: IRInstruction,
  ): boolean {
    if (idx === 1 && call && this.recompile?.byteCopies.has(call)) return true;
    const type = types?.[idx];
    return !type || !this.paramMayBePointer(type) || /\bchar\b/.test(type);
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
      const target = insts[k].jump;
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
    scan: ArgumentScan,
    options: RegisterArgRecoveryOptions = {},
  ): Map<string, ExprNode> {
    const { insts, callIdx, paramTypes } = scan;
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
        const target = operandName(prev.operands[0]);
        if (
          target && argumentIndex(target) >= 0 &&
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
              found.set(rname, scan.mapOperand(dst.register));
            } else if (
              // Special-case x86-64 'lea rdi, str.X'. A rip-relative lea
              // already lifted to the absolute address; the raw operand
              // would only re-read the program counter.
              isLeaMnemonic(prev.mnemonic ?? "") &&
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
                  ? scan.mapExpr(src, suppressString)
                  : scan.mapOperand(address, suppressString),
              );
            } else if (this.readsRedefinedBefore(src, insts, j, callIdx)) {
              // The definition reads a register rewritten before the call
              // (`add x0, x1, 0x68; add x1, x8, 0x68; bl strcoll`): inlined
              // here it would read the NEW value. Keep the register; the
              // assignment statement carries the value at its own program
              // point and temporary folding substitutes it.
              found.set(rname, scan.mapOperand(dst.register));
            } else {
              found.set(rname, scan.mapExpr(src, suppressString));
            }
            if (this.haveAtLeastNArgs(found, recoveryOrder, minimumArgs)) {
              break scan;
            }
          }
        }
      }

      // Handle operands-based assignments
      if (
        prev.opcode === IROpcode.Assign &&
        !(prev.expr instanceof AssignExpression) &&
        prev.operands.length >= 2
      ) {
        const name = operandName(prev.operands[0]);
        if (
          name && argumentIndex(name) >= 0 &&
          this.getFoundRegister(found, name) === undefined
        ) {
          found.set(
            name,
            scan.mapOperand(prev.operands[1], suppressStringFor(name)),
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
