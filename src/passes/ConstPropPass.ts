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
    // Constants are tracked per basic block. Sharing one map across blocks
    // silently assumes a particular traversal order at joins, which selects
    // semantics we have not proved (P0.2).
    for (const block of fn.basicBlocks.values()) {
      let changed: boolean;
      do {
        changed = false;
        // Each sweep restarts from an empty map: block entry has no known
        // constants, and a stale end-of-block value must not reach the top.
        const constMap = new Map<string, number | bigint>();
        for (const inst of block.instructions) {
          // radare2 guards an x86 shift with its masked count
          // (`3,0x3f,&,?{ ... }`): a constant condition selects one arm at
          // lift time, so the guard is no barrier.
          if (this.resolveConstantConditionalEffects(inst)) changed = true;
          if (inst.expr instanceof SystemEffectExpression) {
            if (inst.expr.clobbers === "all") constMap.clear();
            for (
              const name of inst.expr.clobbers === "all"
                ? []
                : inst.expr.clobbers
            ) {
              for (const alias of this.arch.overlappingRegisters(name)) {
                constMap.delete(alias);
              }
            }
            continue;
          }
          if (
            instructionHasStateBarrier(inst) ||
            instructionExprs(inst).some((effect) =>
              effect instanceof ConditionalEffectExpression
            )
          ) {
            // An opaque or path-dependent effect is a hard propagation
            // barrier. Retaining earlier constants would select semantics we
            // have not proved.
            constMap.clear();
            continue;
          }
          // Substitute before folding. A nested substitution can mutate an
          // operand without changing the enclosing expression's identity.
          const folded = this.foldExpression(
            this.propagateConstants(inst.expr, constMap),
          );
          if (folded !== inst.expr) {
            inst.expr = folded;
            changed = true;
          }

          // A call may rewrite every caller-saved register; a pre-call
          // constant must not survive into post-call uses (P0.4).
          if (inst.opcode === IROpcode.Call) {
            for (const reg of constMap.keys()) {
              if (
                !fn.callsPreserveRegisters &&
                !this.arch.isPreservedByCall(inst, reg)
              ) constMap.delete(reg);
            }
            continue;
          }

          // Record constant register assignments; any other write to a
          // register kills its known constant.
          for (const reg of this.writtenRegisters(inst)) {
            for (const alias of this.arch.overlappingRegisters(reg)) {
              constMap.delete(alias);
            }
          }
          if (
            inst.opcode === IROpcode.Assign &&
            inst.operands.length === 1 &&
            inst.expr instanceof ConstantExpression && inst.expr.integer
          ) {
            const dstOp = inst.operands[0];
            if (
              dstOp instanceof IRRegister &&
              dstOp.size === inst.expr.constant.size
            ) {
              // Recording is not progress by itself: every sweep rebuilds the
              // map, so only expression rewrites drive another iteration.
              constMap.set(dstOp.name, inst.expr.constant.value);
            }
          }
        }
      } while (changed);
    }
  }

  /** Every register name this instruction may write. */
  private writtenRegisters(inst: IRInstruction): string[] {
    const written: string[] = [];
    const first = inst.operands?.[0];
    if (first instanceof IRRegister) written.push(first.name);
    for (const effect of instructionExprs(inst)) {
      if (effect instanceof AssignExpression) {
        const dst = effect.dst;
        if (dst instanceof RegisterExpression) {
          written.push(dst.register.name);
        } else if (dst instanceof IRRegister) {
          written.push(dst.name);
        }
      }
    }
    return written;
  }

  /**
   * Replace conditional effects whose condition folds to a constant by the
   * effects of the arm that constant selects (recursively). Returns true
   * when the instruction's effect list changed.
   */
  private resolveConstantConditionalEffects(inst: IRInstruction): boolean {
    const expand = (effects: IRExpression[]): IRExpression[] | undefined => {
      let changed = false;
      const out: IRExpression[] = [];
      for (const effect of effects) {
        if (!(effect instanceof ConditionalEffectExpression)) {
          out.push(effect);
          continue;
        }
        const condition = this.foldExpression(effect.condition);
        if (!(condition instanceof ConstantExpression)) {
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
    if (!expanded || expanded.length === 0) return false;
    inst.exprs = expanded.length > 1 ? expanded : undefined;
    inst.expr = expanded[expanded.length - 1];
    return true;
  }

  private foldExpression(expr?: IRExpression): IRExpression | undefined {
    if (!expr) return expr;
    if (expr instanceof BinaryOpExpression) {
      expr.left = this.foldExpression(expr.left)!;
      expr.right = this.foldExpression(expr.right)!;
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
      expr.operand = this.foldExpression(expr.operand)!;
      if (!expr.floating && expr.operand instanceof ConstantExpression) {
        const folded = foldIntegerUnary(expr.op, expr.operand.constant);
        return folded ? new ConstantExpression(folded) : expr;
      }
      return expr;
    }
    if (expr instanceof AssignExpression) {
      expr.src = this.foldExpression(expr.src)!;
      return expr;
    }
    return expr;
  }

  /** Recursively replace RegisterExpressions with known constants */
  private propagateConstants(
    expr?: IRExpression,
    map = new Map<string, number | bigint>(),
  ): IRExpression | undefined {
    if (!expr) return expr;
    if (expr instanceof RegisterExpression) {
      const val = map.get(expr.register.name);
      if (val !== undefined) {
        return new ConstantExpression(new IRConstant(val, expr.register.size));
      }
      return expr;
    }
    if (expr instanceof BinaryOpExpression) {
      expr.left = this.propagateConstants(expr.left, map)!;
      expr.right = this.propagateConstants(expr.right, map)!;
      return expr;
    }
    if (expr instanceof UnaryOpExpression) {
      expr.operand = this.propagateConstants(expr.operand, map)!;
      return expr;
    }
    if (expr instanceof OpaqueValueExpression) {
      // The inputs of an opaque producer are ordinary values; the produced
      // value itself is never a foldable constant.
      expr.operands = expr.operands.map((operand) =>
        this.propagateConstants(operand, map)!
      );
      return expr;
    }
    if (expr instanceof AssignExpression) {
      expr.src = this.propagateConstants(expr.src, map)!;
      // dst could be an expression, but usually a RegisterExpression
      return expr;
    }
    return expr;
  }
}
