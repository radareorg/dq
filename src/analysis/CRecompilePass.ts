import {
  type AddrRange,
  AssignmentNode,
  BinaryExpr,
  ConstExpr,
  type ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRExpression,
  type IRInstruction,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import type { BranchConditionFact } from "./ConditionRecovery.ts";
import type { ExprMapper } from "../structurer/ExprMapper.ts";
import type { InstructionMapper } from "../structurer/InstructionMapper.ts";

/** Extra evidence used only when preparing C for recompilation. Collect it
 * before call recovery expands stack addresses and folds register copies. */
export class CRecompilePass {
  readonly byteCopies = new Set<IRInstruction>();
  readonly stackObjects = new Map<IRExpression, ExprNode>();
  readonly declarations: VariableDeclNode[] = [];
  private readonly comparisons: BranchConditionFact[] = [];
  private readonly callStarts = new Map<IRInstruction, number>();

  /** Follow full-width copies of an aggregate address within this block.
   * Reaching definitions may have already expanded the frame pointer. */
  stackArgument(
    insts: readonly IRInstruction[],
    index: number,
    reg: string,
    arch: ArchModel,
  ): ExprNode | undefined {
    if (!this.stackObjects.size) return;
    const start = this.callStarts.get(insts[index]);
    if (start === undefined) return;
    for (let i = index - 1; i >= 0 && insts[i].addr >= start; i--) {
      const inst = insts[i];
      if (
        inst.isCall() || inst.isJump() || instructionHasStateBarrier(inst) ||
        inst.unlifted?.length
      ) return;
      for (const effect of instructionExprs(inst).slice().reverse()) {
        if (!(effect instanceof AssignExpression)) return;
        if (!(effect.dst instanceof RegisterExpression)) continue;
        const dst = effect.dst.register;
        if (!arch.sameRegister(dst.name, reg)) continue;
        if (dst.name !== reg || dst.size !== arch.stackSlotSize() * 8) return;
        const address = this.stackObjects.get(effect.src);
        if (address) return address;
        if (
          !(effect.src instanceof RegisterExpression) ||
          effect.src.register.size !== dst.size
        ) return;
        reg = effect.src.register.name;
      }
    }
  }

  private capture(fact: BranchConditionFact): void {
    const { cmp, branch, condition } = fact;
    const range: AddrRange = [cmp.addr, cmp.endAddr];
    const name = "predicate_" + cmp.addr.toString(16);
    const predicate = () => new VarRefExpr(range, name, TypeInfo.boolean());
    this.comparisons.push(fact);
    branch.sourceCondition = new BinaryExpr(
      range,
      BinaryOperator.Ne,
      predicate(),
      new ConstExpr(range, 0),
    );
    cmp.sourceStatement = new AssignmentNode(range, predicate(), condition);
    // The test of a do/while is outside the block containing the assignment.
    this.declarations.push(
      new VariableDeclNode([0, 0], name, TypeInfo.boolean()),
    );
  }

  /** Only previously unannotated instructions are eligible for capture. */
  restore(): void {
    for (const { cmp, branch } of this.comparisons) {
      delete cmp.sourceStatement;
      delete branch.sourceCondition;
    }
  }

  apply(
    blocks: readonly IRBasicBlock[],
    consumed: ReadonlySet<number>,
    expressions: ExprMapper,
    instructions: InstructionMapper,
  ): void {
    for (const block of blocks) {
      const branch = block.instructions.at(-1);
      if (branch && !consumed.has(branch.addr)) {
        const fact = instructions.overwrittenLoopComparison(block);
        if (fact && !consumed.has(fact.cmp.addr)) this.capture(fact);
      }
      for (const inst of block.instructions) {
        if (consumed.has(inst.addr)) continue;
        if (inst.isCall() || inst.tailCall) {
          this.callStarts.set(inst, block.addr);
          // A byte copy can take a literal source despite its void* prototype.
          const target = inst.callTarget || inst.operands[0]?.toString() || "";
          if (/(?:^|\.)_*(?:memcpy|memmove|memcmp)(?:_chk)?$/.test(target)) {
            this.byteCopies.add(inst);
          }
          continue;
        }
        for (const effect of instructionExprs(inst)) {
          if (
            !(effect instanceof AssignExpression) ||
            !(effect.dst instanceof RegisterExpression)
          ) continue;
          const local = expressions.stackObjectAddress(effect.src);
          if (local) this.stackObjects.set(effect.src, local);
        }
      }
    }
  }
}
