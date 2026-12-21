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
  OpaqueValueExpression,
  RegisterExpression,
  someRegisterWrite,
  SystemEffectExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { cancelledRegisterBits } from "../ir/ValueEquality.ts";
import { foldIntegerBinary, foldIntegerUnary } from "../ir/ConstantFolding.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

export class ConstPropPass implements OptimizationPass {
  name = "ConstProp";
  private log = new Logger("ConstPropPass");
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    for (const block of fn.basicBlocks.values()) {
      const known = new Map<string, IRConstant>();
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
        const dst = inst.operands[0];
        if (
          dst instanceof IRRegister && !inst.isCall() && !inst.isJump() &&
          !inst.isReturn() && inst.opcode !== IROpcode.Cmp
        ) kill(dst.name);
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
    known?: ReadonlyMap<string, IRConstant>,
  ): IRExpression | undefined {
    if (!expr) return expr;
    if (expr instanceof RegisterExpression) {
      const reg = expr.register;
      const value = known?.get(reg.name);
      return value && value.size === reg.size && !reg.entry &&
          reg.readAt === undefined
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
