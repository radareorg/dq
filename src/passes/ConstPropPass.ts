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
  IRRegister,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { IROpcode } from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";

export class ConstPropPass implements OptimizationPass {
  name = "ConstProp";
  private log = new Logger("ConstPropPass");

  apply(fn: IRFunction): void {
    this.log.info(`Applying ${this.name} to function ${fn.name}`);
    const constMap = new Map<string, number>();
    let changed: boolean;
    do {
      changed = false;
      for (const block of fn.basicBlocks.values()) {
        for (const inst of block.instructions) {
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

          // 2) If instruction is simple assign of constant to register, record it
          if (
            inst.opcode === IROpcode.Assign &&
            inst.operands.length === 1 &&
            inst.expr instanceof ConstantExpression
          ) {
            const dstOp = inst.operands[0];
            if (dstOp instanceof IRRegister) {
              const reg = dstOp.name;
              const val = inst.expr.constant.value as number;
              if (constMap.get(reg) !== val) {
                constMap.set(reg, val);
                changed = true;
              }
            }
          }

          // 3) Propagate constants in this instruction’s expression
          const propagated = this.propagateConstants(inst.expr, constMap);
          if (propagated !== inst.expr) {
            inst.expr = propagated;
            changed = true;
          }
        }
      }
    } while (changed);
  }

  /** Recursively fold constant subexpressions into single ConstantExpressions */
  private foldExpression(expr?: IRExpression): IRExpression | undefined {
    if (!expr) return expr;
    if (expr instanceof BinaryOpExpression) {
      expr.left = this.foldExpression(expr.left)!;
      expr.right = this.foldExpression(expr.right)!;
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
    if (expr instanceof AssignExpression) {
      expr.src = this.propagateConstants(expr.src, map)!;
      // dst could be an expression, but usually a RegisterExpression
      return expr;
    }
    return expr;
  }
}
