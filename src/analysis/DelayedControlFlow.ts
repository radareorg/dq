import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { EsilLiftResult, EsilParser } from "../r2/esil.ts";
import {
  BasicBlockInfo,
  FunctionCFG,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import { DisassemblyParser } from "./DisassemblyParser.ts";

/** Architecture-proven transfer semantics, before any delay-slot execution. */
export interface DelayedTransferFact {
  kind: "branch" | "call" | "return";
  target: IRExpression;
  /** Required for arithmetic targets whose address width the adapter proves. */
  targetWidth?: number;
  returnAddressBias?: number;
  returnAddressRegister?: string;
  predicate?: IRExpression;
  /** Link-register or other architectural effects, after sampling inputs. */
  before: IRExpression[];
  /** Physical instruction widths; execution policy is independent of count. */
  slotSizes: readonly number[];
  execution: "always" | "taken-only" | "not-taken-only" | "never";
  provenance: string;
  callStorage?: IRInstruction["callStorage"];
}

export interface DelayedTransferAdapter {
  name: string;
  recognizes(op: InstructionInfo, arch: ArchModel): boolean;
  /** Physical layout, available even when transfer semantics are unsupported. */
  slotSizes(op: InstructionInfo, arch: ArchModel): readonly number[];
  decode(
    op: InstructionInfo,
    inst: IRInstruction,
    arch: ArchModel,
    parser: EsilParser,
    prior: readonly IRInstruction[],
  ): DelayedTransferFact | undefined;
}

/**
 * Converts delayed architectural transfers to ordinary ordered IR. Adapters
 * prove CPU semantics; this stage proves slot ownership and preserves input
 * sampling, annulment, side effects, call arguments and return ordering.
 */
export class DelayedControlFlow {
  private entries = new Set<number>();
  private pending = new Map<IRInstruction, DelayedTransferFact>();
  private possibleSlots = new Set<number>();
  private disasm: DisassemblyParser;

  constructor(
    cfg: FunctionCFG,
    private arch: ArchModel,
    private parser: EsilParser,
    private adapters: readonly DelayedTransferAdapter[],
  ) {
    this.disasm = new DisassemblyParser(arch);
    for (const block of cfg.blocks) {
      this.entries.add(block.addr);
      for (const target of block.succs) this.entries.add(target);
      if (typeof block.switchOp?.defaultAddr === "number") {
        this.entries.add(block.switchOp.defaultAddr);
      }
      for (const target of block.switchOp?.cases ?? []) {
        this.entries.add(target.jump);
      }
      for (const target of (block.rawSwitchOp as any)?.cases ?? []) {
        if (typeof target.jump === "number") this.entries.add(target.jump);
      }
      for (const op of block.ops) {
        const adapter = this.adapters.find((candidate) =>
          candidate.recognizes(op, arch)
        );
        const rawCount =
          typeof op.delay === "number" && Number.isSafeInteger(op.delay) &&
            op.delay > 0 && op.delay <= 8
            ? op.delay
            : 0;
        const instructionSize = op.size ?? 0;
        const layout = adapter?.slotSizes(op, arch) ??
          Array<number>(rawCount).fill(instructionSize);
        let next = (op.addr ?? (op as any).offset) + instructionSize;
        for (const size of layout) {
          if (
            !Number.isSafeInteger(next) || !Number.isSafeInteger(size) ||
            size <= 0
          ) break;
          this.possibleSlots.add(next);
          next += size;
        }
      }
      for (const op of [block, ...block.ops]) {
        if (typeof op.jump === "number") this.entries.add(op.jump);
        if (typeof op.fail === "number") this.entries.add(op.fail);
      }
    }
  }

  lift(
    block: BasicBlockInfo,
    op: InstructionInfo,
    inst: IRInstruction,
    prior: readonly IRInstruction[] = [],
  ): EsilLiftResult | undefined {
    const adapter = this.adapters.find((candidate) =>
      candidate.recognizes(op, this.arch)
    );
    if (!adapter) {
      return typeof op.delay === "number" && Number.isSafeInteger(op.delay) &&
          op.delay > 0 &&
          (inst.isJump() || inst.isCall() || inst.isReturn())
        ? this.opaque(op, "unsupported delayed-transfer architecture/protocol")
        : undefined;
    }
    const fact = adapter.decode(op, inst, this.arch, this.parser, prior);
    if (!fact) return this.opaque(op, "unsupported delayed-transfer semantics");
    const index = block.ops.indexOf(op);
    let next = inst.endAddr;
    const slots = block.ops.slice(index + 1, index + 1 + fact.slotSizes.length);
    const previous = index > 0
      ? this.disasm.parseOp(block.ops[index - 1])
      : undefined;
    const pcWidth = this.arch.getRegisterSizes().get(
      this.arch.programCounterName(),
    );
    const targetWidth = fact.target instanceof RegisterExpression
      ? fact.target.register.size
      : fact.targetWidth;
    const layout = adapter.slotSizes(op, this.arch);
    const omittedAnnulledSlot = fact.execution === "never" &&
      slots.length === 0 && index === block.ops.length - 1;
    const valid = !this.possibleSlots.has(inst.addr) &&
      layout.length === fact.slotSizes.length &&
      layout.every((size, i) => size === fact.slotSizes[i]) &&
      !(fact.predicate && fact.kind !== "branch") &&
      !!pcWidth && [16, 32, 64].includes(pcWidth) &&
      (fact.target instanceof ConstantExpression ||
        targetWidth === pcWidth &&
          (!(fact.target instanceof RegisterExpression) ||
            this.arch.isRegister(fact.target.register.name) &&
              this.arch.registerBitWidth(fact.target.register.name) ===
                targetWidth)) &&
      fact.slotSizes.length > 0 && fact.slotSizes.length <= 8 &&
      fact.slotSizes.every((size) => Number.isSafeInteger(size) && size > 0) &&
      (slots.length === fact.slotSizes.length || omittedAnnulledSlot) &&
      (!previous ||
        !(previous.isJump() || previous.isCall() || previous.isReturn())) &&
      slots.every((slot, i) => {
        const address = slot.addr ?? (slot as any).offset;
        const size = fact.slotSizes[i];
        const decoded = this.disasm.parseOp(slot);
        const contiguous = Number.isSafeInteger(size) && size > 0 &&
          address === next && slot.size === size && !this.entries.has(address);
        next += size;
        return contiguous && !decoded.isJump() && !decoded.isCall() &&
          !decoded.isReturn() &&
          !this.adapters.some((candidate) =>
            candidate.recognizes(slot, this.arch)
          );
      }) &&
      (fact.kind === "call" || index + 1 + slots.length === block.ops.length) &&
      (!fact.predicate || fact.kind !== "branch" ||
        (typeof op.fail !== "number" || op.fail === next) &&
          (typeof block.fail !== "number" || block.fail === next)) &&
      (fact.execution === "always" || fact.execution === "never" ||
        !!fact.predicate);
    if (!valid) {
      return this.opaque(op, "unproven delay-slot ownership/control flow");
    }
    this.pending.set(inst, fact);
    inst.callStorage = fact.callStorage;
    if (
      fact.kind === "branch" && !fact.predicate &&
      fact.target instanceof ConstantExpression &&
      typeof fact.target.constant.value === "number"
    ) {
      // Some decoders classify an unconditional delayed branch as CJmp.
      // The adapter proved there is no false edge; retain all target blocks.
      block.jump = fact.target.constant.value;
      block.fail = undefined;
      block.succs = [fact.target.constant.value];
      (inst as any).jump = fact.target.constant.value;
      delete (inst as any).fail;
    }
    inst.opcode = fact.kind === "call"
      ? IROpcode.Call
      : fact.kind === "return"
      ? IROpcode.Ret
      : fact.predicate
      ? IROpcode.CJmp
      : IROpcode.Jmp;
    return {
      complete: true,
      effects: [...fact.before, this.transfer(fact)],
      partialEffects: [],
      unliftedTokens: [],
    };
  }

  private transfer(fact: DelayedTransferFact): IRExpression {
    const jump = new AssignExpression(
      new RegisterExpression(
        new IRRegister(
          this.arch.programCounterName(),
          this.arch.registerBitWidth(this.arch.programCounterName()),
        ),
      ),
      fact.target,
    );
    return fact.predicate
      ? new ConditionalEffectExpression(fact.predicate, [jump], [])
      : jump;
  }

  private opaque(op: InstructionInfo, reason: string): EsilLiftResult {
    const unliftedTokens = ["<delay-slot>"];
    return {
      complete: false,
      effects: [new UnknownEffectExpression(reason, unliftedTokens, op.esil)],
      partialEffects: [],
      unliftedTokens,
    };
  }

  normalize(fn: IRFunction, block: IRBasicBlock): void {
    // Building the temporary name set copies the full register profile.
    // Most blocks have no delayed transfers to lower.
    if (
      !this.pending.size ||
      !block.instructions.some((inst) => this.pending.has(inst))
    ) return;
    const ordered: IRInstruction[] = [];
    const names = new Set([
      ...this.arch.getRegisterSizes().keys(),
      ...fn.args.map((arg) => arg.name),
      ...fn.locals.map((local) => local.name),
    ]);
    const temporary = (
      inst: IRInstruction,
      role: string,
      type: TypeInfo,
    ): IRRegister => {
      let name = `__delay_${role}_${inst.addr.toString(16)}`;
      while (names.has(name)) name += "_";
      names.add(name);
      fn.locals.push({ name, type, addr: inst.addr, synthetic: true });
      return new IRRegister(name, type.size, type);
    };
    const writesPc = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return [effect.condition, ...effect.whenTrue, ...effect.whenFalse].some(
          writesPc,
        );
      }
      return effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression &&
        this.arch.isProgramCounter(effect.dst.register.name);
    };
    for (let i = 0; i < block.instructions.length; i++) {
      const inst = block.instructions[i];
      const fact = this.pending.get(inst);
      if (!fact) {
        ordered.push(inst);
        continue;
      }
      inst.returnAddressBias = fact.returnAddressBias;
      if (fact.kind === "return") {
        inst.returnAddressRegister = fact.returnAddressRegister ??
          (fact.target instanceof RegisterExpression
            ? fact.target.register.name
            : undefined);
      }
      const slots = block.instructions.slice(
        i + 1,
        i + 1 + fact.slotSizes.length,
      );
      const valid = fact.execution === "never" ||
        slots.every((slot) =>
          !slot.unlifted?.length && !instructionHasStateBarrier(slot) &&
          (slot.expr !== undefined || slot.opcode === IROpcode.Nop ||
            (slot as any).opType === "nop") &&
          !instructionExprs(slot).some(writesPc)
        );
      if (!valid) {
        inst.unlifted = ["<delay-slot>"];
        inst.expr = new UnknownEffectExpression(
          "unmodeled delay-slot effect",
          inst.unlifted,
          (inst as any).esil,
        );
        inst.exprs = undefined;
        ordered.push(inst);
        continue;
      }
      // Inputs are sampled before even the link write: a slot may overwrite
      // the condition, target, or link register without changing the transfer.
      const before: IRExpression[] = [];
      let predicate: IRRegister | undefined;
      if (fact.predicate) {
        predicate = temporary(inst, "condition", TypeInfo.boolean());
        before.push(
          new AssignExpression(
            new RegisterExpression(predicate),
            new BinaryOpExpression(
              BinaryOperator.Ne,
              fact.predicate,
              new ConstantExpression(new IRConstant(0, 1)),
            ),
          ),
        );
      }
      let target = fact.target;
      if (!(target instanceof ConstantExpression)) {
        const saved = temporary(
          inst,
          "target",
          target instanceof RegisterExpression && target.register.typeInfo &&
            target.register.typeInfo.size === target.register.size
            ? target.register.typeInfo
            : TypeInfo.integer(
              target instanceof RegisterExpression
                ? target.register.size
                : fact.targetWidth!,
              false,
            ),
        );
        before.push(
          new AssignExpression(new RegisterExpression(saved), target),
        );
        target = new RegisterExpression(saved);
        if (fact.kind === "call") {
          inst.operands = [saved];
          inst.sampledCallee = target;
        }
      }
      before.push(...fact.before);
      if (before.length) {
        // Zero length distinguishes the capture from the real transfer for
        // call-site lookup while retaining its original machine address.
        const prepare = new IRInstruction(
          inst.addr,
          inst.addr,
          IROpcode.Assign,
          [],
          before.at(-1),
        );
        if (before.length > 1) prepare.exprs = before;
        ordered.push(prepare);
      }
      if (fact.execution !== "never") {
        for (const slot of slots) {
          if (fact.execution !== "always") {
            const condition = new RegisterExpression(predicate!);
            const guarded = fact.execution === "taken-only"
              ? condition
              : new UnaryOpExpression(UnaryOperator.LogicalNot, condition);
            slot.expr = new ConditionalEffectExpression(
              guarded,
              instructionExprs(slot),
              [],
            );
            slot.exprs = undefined;
            slot.opcode = IROpcode.Assign;
            slot.operands = [];
          }
          ordered.push(slot);
        }
      }
      const lowered = {
        ...fact,
        target,
        predicate: predicate ? new RegisterExpression(predicate) : undefined,
      };
      inst.expr = this.transfer(lowered);
      inst.exprs = undefined;
      inst.branchPredicate = predicate;
      if (predicate) inst.operands = [predicate];
      ordered.push(inst);
      i += slots.length;
    }
    block.instructions = ordered;
  }
}
