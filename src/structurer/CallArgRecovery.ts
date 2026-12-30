import {
  localRegion,
  readsStaleValue,
  registerDefinitionBefore,
} from "../analysis/RegisterInputs.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  collectRegisterReads,
  ConditionalEffectExpression,
  ConstantExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  memoryBitWidth,
  MemoryExpression,
  operandLiteral,
  operandName,
  RegisterExpression,
  someExpressionRegisterWrite,
  someRegisterWrite,
  storeReference,
} from "../ir/IR.ts";
import {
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
import { addressOperand, isAddressCalculation } from "../arch/Instructions.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";

/** Shared inputs for a call's register and outgoing stack scans. */
export interface ArgumentScan {
  insts: IRInstruction[];
  callIdx: number;
  paramTypes?: (string | undefined)[];
  mapExpr(
    expr: IRExpression,
    suppressString?: boolean,
    at?: IRInstruction,
  ): ExprNode;
  mapOperand(op: IROperand, suppressString?: boolean): ExprNode;
}

export interface RegisterArgRecoveryOptions {
  /** Per-call ABI storage candidates, independent of the current function's inputs. */
  candidateRegisters?: readonly string[];
  /** Stop once this many leading ABI argument registers have values. */
  minimumArgs?: number;
  /** A register-passed ellipsis may have explicit copies before the fixed slots. */
  registerVarargs?: boolean;
  blocks?: ReadonlyMap<number, number>;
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
  /** Stack writes and adjustments still observed after argument or constant recovery. */
  readonly retainedStackEffects = new Set<number>();

  constructor(
    private r2?: Radare2Interface,
    private arch = ArchModel.fromRadare2(r2),
  ) {}

  /** The register-profile backed architecture model shared with helpers. */
  archModel(): ArchModel {
    return this.arch;
  }

  getArgRegisters(): string[] {
    if (!this.cachedArgRegs) {
      this.cachedArgRegs = this.arch.getArgumentRegisters();
      for (const diagnostic of this.arch.getDiagnostics()) {
        this.log.warn(diagnostic);
      }
    }
    return this.cachedArgRegs;
  }

  usesStackArguments(call?: IRInstruction): boolean {
    // Explicit register inputs take precedence over a stack-based caller.
    // Additional variadic spills are recovered independently.
    return !call?.callStorage?.argumentRegisters.length &&
      this.arch.usesStackArguments();
  }

  // At an untyped AAPCS call a store to [sp] alone could be a spill.
  // Require it to be interleaved with a full register setup: the
  // stored word frees an argument register for its final value.
  armOutgoingWord(
    scan: ArgumentScan,
    slots: string[],
    blocks?: ReadonlyMap<number, number>,
    direct?: number,
  ): ExprNode | undefined {
    if (
      !this.arch.arm.literalPool || slots.length !== 4 ||
      direct === undefined && scan.paramTypes
    ) {
      return;
    }
    const { insts, callIdx } = scan;
    const local = localRegion(insts, callIdx, blocks);
    const pending = new Set(slots);
    const reads = new Set<string>();
    let stack: { dst: MemoryExpression; inst: IRInstruction } | undefined;
    for (let i = callIdx - 1; i >= Math.max(0, callIdx - 32); i--) {
      const inst = insts[i];
      if (
        !local(inst) || inst.isCall() ||
        someRegisterWrite(inst, (r) => this.arch.isStackPointer(r))
      ) return;
      const effects = instructionExprs(inst);
      if (!effects.length) return;
      for (const effect of effects) {
        if (!(effect instanceof AssignExpression)) return;
        const dst = effect.dst;
        if (dst instanceof MemoryExpression) {
          const ref = dst.memref;
          if (
            stack || effects.length !== 1 || !hasFixedBaseOffset(ref) ||
            !this.arch.isStackPointer(ref.base.name) || ref.offset !== 0 ||
            memoryBitWidth(ref) !== 32 ||
            !(effect.src instanceof RegisterExpression) ||
            !slots.includes(effect.src.register.name) ||
            pending.has(effect.src.register.name)
          ) return;
          stack = { dst, inst };
        } else if (
          dst instanceof RegisterExpression && pending.delete(dst.register.name)
        ) {
          // A slot already used to prepare another argument may be scratch.
          if (reads.has(dst.register.name) || dst.register.size !== 32) return;
        }
      }
      if (direct !== undefined && !stack) {
        // A variadic callee saves its trailing argument registers
        // contiguously with the caller's stack arguments. Accept an
        // immediately preceding store only after four independent moves.
        if (
          effects.length !== 1 || !(effects[0] instanceof AssignExpression) ||
          !(effects[0].dst instanceof RegisterExpression) ||
          !(effects[0].src instanceof RegisterExpression) ||
          slots.includes(effects[0].src.register.name) || callIdx - i > 4
        ) return;
        if (!pending.size && callIdx - i === 4) continue;
      }
      if (!pending.size) {
        if (direct !== undefined) {
          if (
            !stack || callIdx - i !== 5 ||
            scan.paramTypes && scan.paramTypes.length >= slots.length ||
            this.callParameters(insts[callIdx])?.exact
          ) return;
          const save = this.r2?.getOpsAt?.(direct, 1)?.[0];
          const args = save?.opex?.operands;
          if (
            !save || save.addr !== direct || save.type !== "push" ||
            save.cond && save.cond !== "al" ||
            !args || !args.length || args.length >= slots.length ||
            !args.every((a, k) =>
              a.type === "reg" &&
              a.value === slots[slots.length - args.length + k]
            )
          ) return;
        }
        // Read the stored word, not the register that has since been reused.
        if (stack) return scan.mapExpr(stack.dst, true, stack.inst);
        return;
      }
      collectRegisterReads(inst, reads);
    }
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
    while (beforeIdx > 0) {
      const def = registerDefinitionBefore(
        scan.insts,
        beforeIdx,
        regName,
        this.arch,
      );
      if (!def) return;
      const { src, idx } = def;
      const inst = scan.insts[idx];
      const address = addressOperand(inst);
      if (address && !(src instanceof ConstantExpression)) {
        const mapped = scan.mapOperand(address);
        return mapped instanceof MemExpr ? mapped.expr : new UnaryExpr(
          [inst.addr, inst.endAddr],
          UnaryOperator.AddressOf,
          mapped,
        );
      }
      if (
        !(src instanceof RegisterExpression) ||
        this.arch.sameRegister(src.register.name, regName)
      ) return scan.mapExpr(src);
      regName = src.register.name;
      beforeIdx = idx;
    }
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
      exact: sig.reflowExactSignature === true,
      variadic: types.length < sig.args.length,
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

  // Reloading a tested pointer at the call could pass a different
  // value from the one which selected this path.
  testedLoad(insts: IRInstruction[], call: number, name: string): boolean {
    for (let i = call - 1; i >= Math.max(0, call - 32); i--) {
      const inst = insts[i];
      if (inst.isCall() || inst.isReturn()) break;
      if (
        insts[i + 1]?.opcode === IROpcode.CJmp &&
        inst.opcode === IROpcode.Cmp && inst.operands.some((o) =>
          this.arch.sameRegister(operandName(o), name)
        )
      ) return true;
      if (someRegisterWrite(inst, (r) => this.arch.sameRegister(r, name))) {
        break;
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
    const argRegNames = options.candidateRegisters ?? this.getArgRegisters();
    const argumentIndex = (name: string): number =>
      argRegNames.findIndex((candidate) =>
        this.arch.sameRegister(candidate, name)
      );
    const recoveryOrder = options.requiredRegisters ?? argRegNames;
    const minimumArgs = Math.max(1, options.minimumArgs ?? 2);
    const limit = 500;
    const found = new Map<string, ExprNode>();
    const required = recoveryOrder.slice(0, minimumArgs);
    const complete = () =>
      required.length === minimumArgs &&
      required.every((slot) => this.getFoundRegister(found, slot));
    const selectedByMove = new Set<string>();
    const pending = (slot: string) =>
      !selectedByMove.has(slot) && !this.getFoundRegister(found, slot);
    // A partial or guarded write leaves a composite value in the ABI slot.
    // Do not recover its source or look through it to a stale full write.
    const protect = (inst: IRInstruction, written: string, guarded = false) => {
      const views = this.arch.registerViews(written);
      for (const slot of argRegNames) {
        if (
          views.has(slot) &&
          (guarded || !this.arch.registerWriteDefines(written, slot)) &&
          pending(slot)
        ) {
          found.set(slot, new VarRefExpr([inst.addr, inst.endAddr], slot));
        }
      }
    };
    // A non-char pointer parameter (`void *`, `int *`, …) wants the pointer,
    // not the decoded string, so a folded string address renders as `str.foo`.
    const suppressStringFor = (rname: string): boolean =>
      paramTypes !== undefined &&
      !this.wantsStringLiteral(
        paramTypes,
        argumentIndex(rname),
        insts[callIdx],
      );

    const local = localRegion(insts, callIdx, options.blocks);
    scan: for (let j = callIdx - 1; j >= 0 && j >= callIdx - limit; j--) {
      const prev = insts[j];
      if (prev.unlifted?.length || instructionHasStateBarrier(prev)) break;
      if (prev.isCall()) break;
      if (complete()) {
        // Only extend a complete setup with a copy into the next ABI
        // slot. A temporary read by the setup is not evidence of an arg.
        const next = argRegNames.find(pending);
        const copy = prev.expr;
        if (
          !options.registerVarargs || !next ||
          prev.opcode !== IROpcode.Assign ||
          instructionExprs(prev).length !== 1 ||
          !(copy instanceof AssignExpression) ||
          !(copy.dst instanceof RegisterExpression) ||
          !(copy.src instanceof RegisterExpression ||
            copy.src instanceof ConstantExpression) ||
          !this.arch.registerWriteDefines(copy.dst.register.name, next) ||
          this.defHasMergeBeforeCall(insts, j, callIdx)
        ) break;
        const reads = new Set<string>();
        for (let k = j; k < callIdx; k++) {
          if (!local(insts[k])) break scan;
          collectRegisterReads(insts[k], reads);
        }
        if ([...reads].some((reg) => this.arch.sameRegister(reg, next))) break;
      }
      if (prev.opcode === IROpcode.Cmov) {
        // The conditional move is this register's last definition; an
        // older plain definition behind it is only one arm. Leave the slot
        // to the conditional-move recovery.
        const target = operandName(prev.operands[0]);
        if (target) {
          protect(prev, target);
          const slot = argRegNames[argumentIndex(target)];
          if (slot && pending(slot)) selectedByMove.add(slot);
        }
        continue;
      }

      const effects = instructionExprs(prev);
      for (let i = effects.length - 1; i >= 0; i--) {
        const effect = effects[i];
        if (effect instanceof ConditionalEffectExpression) {
          // Neither arm alone supplies the argument at the join.
          someExpressionRegisterWrite(effect, (written) => {
            protect(prev, written, true);
            return false;
          });
          continue;
        }
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        const src = effect.src;
        if (dst instanceof RegisterExpression) {
          const rname = dst.register.name;
          protect(prev, rname);
          const slot = argRegNames[argumentIndex(rname)];
          if (slot && pending(slot)) {
            const suppressString = suppressStringFor(rname);
            if (this.defHasMergeBeforeCall(insts, j, callIdx)) {
              // Another path joins between this definition and the call
              // (compiler merged the call of several branch arms), so the
              // value is path-dependent: keep the register reference and
              // let the per-path assignments carry the values.
              const bits = this.arch.registerBitWidth(slot);
              found.set(
                slot,
                scan.mapOperand(
                  bits && slot !== rname
                    ? new IRRegister(slot, bits)
                    : dst.register,
                ),
              );
            } else if (
              // Special-case x86-64 'lea rdi, str.X'. A rip-relative lea
              // already lifted to the absolute address; the raw operand
              // would only re-read the program counter.
              isAddressCalculation(prev) &&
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
                  ? scan.mapExpr(src, suppressString, prev)
                  : scan.mapOperand(address, suppressString),
              );
            } else if (
              src instanceof MemoryExpression &&
                this.testedLoad(insts, callIdx, rname) ||
              readsStaleValue(src, insts, callIdx, this.arch, j)
            ) {
              // The definition reads a register rewritten before the call
              // (`add x0, x1, 0x68; add x1, x8, 0x68; bl strcoll`): inlined
              // here it would read the NEW value. Keep the register; the
              // assignment statement carries the value at its own program
              // point and temporary folding substitutes it.
              found.set(rname, scan.mapOperand(dst.register));
            } else {
              found.set(rname, scan.mapExpr(src, suppressString, prev));
            }
            if (complete() && !options.registerVarargs) {
              break scan;
            }
          }
        }
      }

      // Handle operands-based assignments
      if (
        prev.opcode === IROpcode.Assign &&
        !effects.length &&
        prev.operands.length >= 2
      ) {
        const name = operandName(prev.operands[0]);
        if (!name) continue;
        protect(prev, name);
        const slot = argRegNames[argumentIndex(name)];
        if (slot && pending(slot)) {
          found.set(
            name,
            scan.mapOperand(prev.operands[1], suppressStringFor(name)),
          );
          if (complete() && !options.registerVarargs) break;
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

  getFoundRegister(found: Map<string, ExprNode>, name: string) {
    return found.get(name) ?? this.arch.registerValue(found, name);
  }
}
