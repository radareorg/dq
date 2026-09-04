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
  instructionHasUnknownEffect,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRRegister,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { IROpcode } from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

export class ConstPropPass implements OptimizationPass {
  name = "ConstProp";
  private log = new Logger("ConstPropPass");
  private arch: ArchModel;

  /** Register aliasing (rbx/ebx, x8/w8) drives the zero-idiom fold. */
  constructor(arch: ArchModel = ArchModel.fromRegisterProfile()) {
    this.arch = arch;
  }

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
        const constMap = new Map<string, number>();
        for (const inst of block.instructions) {
          // radare2 guards an x86 shift with its masked count
          // (`3,0x3f,&,?{ ... }`): a constant condition selects one arm at
          // lift time, so the guard is no barrier.
          if (this.resolveConstantConditionalEffects(inst)) changed = true;
          if (
            instructionHasUnknownEffect(inst) ||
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
          // 1) Fold nested constant expressions
          const folded = this.foldExpression(inst.expr);
          if (folded !== inst.expr) {
            inst.expr = folded;
            changed = true;
          }

          // 2) Propagate constants in this instruction’s expression before
          // its own writes take effect.
          const propagated = this.propagateConstants(inst.expr, constMap);
          if (propagated !== inst.expr) {
            inst.expr = propagated;
            changed = true;
          }

          // 3) A call may rewrite every caller-saved register; a pre-call
          // constant must not survive into post-call uses (P0.4).
          if (inst.opcode === IROpcode.Call) {
            for (const reg of constMap.keys()) {
              if (
                !fn.callsPreserveRegisters &&
                !this.arch.isPreservedAcrossCalls(reg)
              ) constMap.delete(reg);
            }
            continue;
          }

          // 4) Record constant register assignments; any other write to a
          // register kills its known constant.
          for (const reg of this.writtenRegisters(inst)) {
            constMap.delete(reg);
          }
          if (
            inst.opcode === IROpcode.Assign &&
            inst.operands.length === 1 &&
            inst.expr instanceof ConstantExpression
          ) {
            const dstOp = inst.operands[0];
            if (dstOp instanceof IRRegister) {
              // Recording is not progress by itself: every sweep rebuilds the
              // map, so only expression rewrites drive another iteration.
              constMap.set(dstOp.name, inst.expr.constant.value as number);
            }
          }
        }
      } while (changed);
    }
  }

  /** Every register name this instruction may write. */
  private writtenRegisters(inst: {
    opcode: IROpcode;
    operands: unknown[];
  }): string[] {
    const written: string[] = [];
    const first = inst.operands?.[0];
    if (first instanceof IRRegister) written.push(first.name);
    for (const effect of instructionExprs(inst as any)) {
      if (effect instanceof AssignExpression) {
        const dst = effect.dst as unknown;
        if (dst instanceof RegisterExpression) {
          written.push(dst.register.name);
        } else if (dst instanceof IRRegister) {
          written.push(dst.name);
        }
      }
    }
    return written;
  }

  /** Recursively fold constant subexpressions into single ConstantExpressions */
  /**
   * Width of the narrower view when `expr` xors or subtracts two views of
   * the same physical register (`rax ^ eax`, `r14d ^ r14`): every bit the
   * narrower view covers is zero in the result.
   */
  private selfCancelWidth(expr: IRExpression): number | undefined {
    if (
      !(expr instanceof BinaryOpExpression) ||
      (expr.op !== BinaryOperator.Xor && expr.op !== BinaryOperator.Sub) ||
      !(expr.left instanceof RegisterExpression) ||
      !(expr.right instanceof RegisterExpression)
    ) {
      return undefined;
    }
    const left = expr.left.register;
    const right = expr.right.register;
    if (!this.arch.sameRegister(left.name, right.name)) return undefined;
    return Math.min(left.size, right.size);
  }

  /**
   * `xor reg, reg` zero idioms. radare2 lifts the 32-bit form with mixed
   * views, `(rax ^ eax) & 0xffffffff`, so the cancellation is only visible
   * once the mask is known to keep no bit the views disagree on.
   */
  private zeroIdiom(expr: BinaryOpExpression): ConstantExpression | undefined {
    const zero = (size: number) =>
      new ConstantExpression(new IRConstant(0, size as any));
    if (expr.op === BinaryOperator.And) {
      const [inner, mask] = expr.right instanceof ConstantExpression
        ? [expr.left, expr.right]
        : [expr.right, expr.left];
      if (!(mask instanceof ConstantExpression)) return undefined;
      const width = this.selfCancelWidth(inner);
      if (width === undefined) return undefined;
      const bits = BigInt(mask.constant.value);
      return bits === (1n << BigInt(width)) - 1n ? zero(width) : undefined;
    }
    const width = this.selfCancelWidth(expr);
    if (width === undefined) return undefined;
    const same = (expr.left as RegisterExpression).register.name ===
      (expr.right as RegisterExpression).register.name;
    return same ? zero(width) : undefined;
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
      const zeroed = this.zeroIdiom(expr);
      if (zeroed) return zeroed;
      if (
        expr.left instanceof ConstantExpression &&
        expr.right instanceof ConstantExpression
      ) {
        const l = expr.left.constant.value as number;
        const r = expr.right.constant.value as number;
        let result: number;
        switch (expr.op as BinaryOperator) {
          case BinaryOperator.Add:
            result = l + r;
            break;
          case BinaryOperator.Sub:
            result = l - r;
            break;
          case BinaryOperator.Mul:
            result = l * r;
            break;
          case BinaryOperator.Div:
            result = Math.trunc(l / r);
            break;
          case BinaryOperator.Mod:
            result = l % r;
            break;
          case BinaryOperator.And:
            result = l & r;
            break;
          case BinaryOperator.Or:
            result = l | r;
            break;
          case BinaryOperator.Xor:
            result = l ^ r;
            break;
          case BinaryOperator.Shl:
            result = l << r;
            break;
          case BinaryOperator.Shr:
            result = l >>> r;
            break;
          default:
            return expr;
        }
        return new ConstantExpression(
          new IRConstant(result, expr.left.constant.size),
        );
      }
      return expr;
    }
    if (expr instanceof UnaryOpExpression) {
      expr.operand = this.foldExpression(expr.operand)!;
      if (expr.operand instanceof ConstantExpression) {
        const v = expr.operand.constant.value as number;
        let result: number;
        switch (expr.op) {
          case "-":
            result = -v;
            break;
          case "~":
            result = ~v;
            break;
          case "!":
            result = v === 0 ? 1 : 0;
            break;
          default:
            return expr;
        }
        return new ConstantExpression(
          new IRConstant(result, expr.operand.constant.size),
        );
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
    map = new Map<string, number>(),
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
