// src/passes/ConstPropPass.ts
// -----------------------------------------------------------------------------
// Constant Propagation Pass
// Scans IRFunctions to identify and fold constant expressions,
// and propagates constant register values where possible.
// Implements the OptimizationPass interface.
// -----------------------------------------------------------------------------

import { OptimizationPass } from "./OptimizationPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  NullishExpression,
  OpaqueValueExpression,
  RegisterExpression,
  someRegisterWrite,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownValueExpression,
} from "../ir/IR.ts";
import { cancelledRegisterBits } from "../ir/ValueEquality.ts";
import { foldIntegerBinary, foldIntegerUnary } from "../ir/ConstantFolding.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

type RegisterValue = IRConstant | UnknownValueExpression | {
  literal: NullishExpression | ConstantExpression;
  size: number;
};

export class ConstPropPass implements OptimizationPass {
  name = "ConstProp";
  private log = new Logger("ConstPropPass");
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    for (const block of fn.basicBlocks.values()) {
      const known = new Map<string, RegisterValue>();
      const kill = (name: string) => {
        if (known.size) {
          for (const alias of this.arch.overlappingRegisters(name)) {
            known.delete(alias);
          }
        }
        return false;
      };
      for (const inst of block.instructions) {
        this.resolveConstantConditionalEffects(inst);
        const effects = instructionExprs(inst);
        if (
          effects.length === 1 && inst.expr instanceof SystemEffectExpression
        ) {
          if (inst.expr.clobbers === "all") known.clear();
          else inst.expr.clobbers.forEach(kill);
          continue;
        }
        if (
          inst.unlifted?.length || instructionHasStateBarrier(inst) ||
          effects.some((e) => e instanceof ConditionalEffectExpression)
        ) {
          known.clear();
          continue;
        }
        // Packet effects can see earlier writes in the same instruction.
        // Never substitute packet-entry values into a later effect.
        if (effects.length === 1 && !inst.isCall()) {
          inst.expr = this.foldExpression(effects[0], known)!;
          if (inst.exprs?.length) inst.exprs[0] = inst.expr;
        }
        if (inst.isCall() && !fn.callsPreserveRegisters) {
          for (const name of known.keys()) {
            if (!this.arch.isPreservedByCall(inst, name)) known.delete(name);
          }
        }
        if (known.size) someRegisterWrite(inst, kill);
        if (inst.isCall() && !fn.callsPreserveRegisters) {
          this.recordLeafWrites(inst, known);
        }
        const dst = inst.operands[0];
        if (
          dst instanceof IRRegister && !inst.isCall() && !inst.isJump() &&
          !inst.isReturn() && inst.opcode !== IROpcode.Cmp
        ) kill(dst.name);
        if (
          effects.length === 1 && inst.opcode === IROpcode.Assign &&
          inst.expr instanceof AssignExpression &&
          inst.expr.dst instanceof RegisterExpression &&
          (inst.expr.src instanceof NullishExpression ||
            fn.javascriptVm === "hermes" &&
              inst.expr.src instanceof ConstantExpression &&
              inst.expr.src.constant.size === 0)
        ) {
          const reg = inst.expr.dst.register;
          known.set(reg.name, { literal: inst.expr.src, size: reg.size });
        }
        if (
          inst.opcode === IROpcode.Assign && inst.operands.length === 1 &&
          dst instanceof IRRegister && effects.length === 1 &&
          inst.expr instanceof ConstantExpression && inst.expr.integer &&
          dst.size === inst.expr.constant.size
        ) {
          known.set(dst.name, inst.expr.constant);
        }
      }
    }
  }

  // Even a memory-pure leaf can have observable outputs in scratch
  // registers. Leave ordinary results to the ABI call mapper.
  private recordLeafWrites(
    inst: IRInstruction,
    known: Map<string, RegisterValue>,
  ): void {
    const summary = inst.callSummary;
    const writes = summary?.effects?.registerWrites;
    if (
      !summary || !writes?.length || inst.conditionalCall ||
      inst.sampledCallee ||
      inst.delaySlots || inst.opType !== "call" || inst.jump !== summary.address
    ) return;
    const arch = this.arch;
    for (const { name, constant } of writes) {
      const width = arch.registerBitWidth(name);
      const result = arch.isReturnRegister(name) ||
        arch.sameRegister(name, inst.callStorage?.returnRegister) ||
        inst.callStorage?.returnRegisters?.some((r) =>
          arch.sameRegister(name, r)
        );
      for (const view of arch.registerViews(name)) {
        known.delete(view);
        const bits = arch.registerBitWidth(view);
        if (result || !bits || bits > 64 || !width || width > 64) continue;
        if (constant === undefined || !arch.registerWriteCovers(name, view)) {
          known.set(
            view,
            new UnknownValueExpression(
              view + " after call to " + summary.name,
              inst.addr,
            ),
          );
          continue;
        }
        const shift = arch.registerBitOffset(view, name) ?? 0;
        const value = BigInt.asUintN(
          bits,
          BigInt.asUintN(width, BigInt(constant)) >> BigInt(shift),
        );
        known.set(
          view,
          new IRConstant(
            value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value,
            bits,
          ),
        );
      }
    }
  }

  /**
   * Replace conditional effects whose condition folds to a constant by the
   * effects of the arm that constant selects (recursively).
   */
  private resolveConstantConditionalEffects(inst: IRInstruction): void {
    const expand = (effects: IRExpression[]): IRExpression[] | undefined => {
      let changed = false;
      const out: IRExpression[] = [];
      for (const effect of effects) {
        if (!(effect instanceof ConditionalEffectExpression)) {
          out.push(effect);
          continue;
        }
        const condition = this.foldExpression(effect.condition);
        if (!(condition instanceof ConstantExpression) || !condition.integer) {
          out.push(effect);
          continue;
        }
        const taken = Number(condition.constant.value) !== 0
          ? effect.whenTrue
          : effect.whenFalse;
        out.push(...(expand(taken) ?? taken));
        changed = true;
      }
      return changed ? out : undefined;
    };
    const current = instructionExprs(inst);
    const expanded = expand(current);
    if (!expanded || expanded.length === 0) return;
    inst.exprs = expanded.length > 1 ? expanded : undefined;
    inst.expr = expanded[expanded.length - 1];
  }

  private foldExpression(
    expr?: IRExpression,
    known?: ReadonlyMap<string, RegisterValue>,
  ): IRExpression | undefined {
    if (!expr) return expr;
    if (expr instanceof RegisterExpression) {
      const reg = expr.register;
      const value = known?.get(reg.name);
      if (reg.entry || reg.readAt !== undefined) return expr;
      if (value instanceof UnknownValueExpression) return value;
      if (value && "literal" in value) {
        return value.size === reg.size ? value.literal : expr;
      }
      return value && value.size === reg.size
        ? new ConstantExpression(
          new IRConstant(value.value, value.size, value.typeInfo),
        )
        : expr;
    }
    if (expr instanceof OpaqueValueExpression) {
      expr.operands = expr.operands.map((v) => this.foldExpression(v, known)!);
      return expr;
    }
    if (expr instanceof BinaryOpExpression) {
      expr.left = this.foldExpression(expr.left, known)!;
      expr.right = this.foldExpression(expr.right, known)!;
      if (expr.floating) return expr;
      const bits = cancelledRegisterBits(expr, this.arch);
      if (bits) return new ConstantExpression(new IRConstant(0, bits));
      if (
        expr.left instanceof ConstantExpression &&
        expr.right instanceof ConstantExpression
      ) {
        const folded = foldIntegerBinary(
          expr.op,
          expr.left.constant,
          expr.right.constant,
          expr.integer,
        );
        return folded ? new ConstantExpression(folded) : expr;
      }
      return expr;
    }
    if (expr instanceof UnaryOpExpression) {
      expr.operand = this.foldExpression(expr.operand, known)!;
      if (!expr.floating && expr.operand instanceof ConstantExpression) {
        const folded = foldIntegerUnary(expr.op, expr.operand.constant);
        return folded ? new ConstantExpression(folded) : expr;
      }
      return expr;
    }
    if (expr instanceof AssignExpression) {
      expr.src = this.foldExpression(expr.src, known)!;
      return expr;
    }
    return expr;
  }
}
