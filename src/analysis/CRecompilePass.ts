import {
  type AddrRange,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  type ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRExpression,
  type IRInstruction,
  IRRegister,
  MemoryExpression,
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
  private readonly replaced: IRInstruction[] = [];

  /** GCC -Oz uses a push/pop pair for small 64-bit constants. The scratch
   * slot has no intervening users or alternate entry within a basic block. */
  private immediatePop(push: IRInstruction, pop: IRInstruction): void {
    const dst = pop.operands[0];
    if (
      push.mnemonic !== "push" || push.endAddr !== pop.addr ||
      !(dst instanceof IRRegister) || dst.size !== 64 || dst.name === "rsp" ||
      push.sourceStatement || pop.sourceStatement ||
      instructionHasStateBarrier(push) || instructionHasStateBarrier(pop) ||
      push.unlifted?.length || pop.unlifted?.length
    ) return;
    const stores = instructionExprs(push), loads = instructionExprs(pop);
    const store = stores[0], load = loads[0];
    if (
      stores.length !== 2 || loads.length !== 3 ||
      !(store instanceof AssignExpression) ||
      !(store.dst instanceof MemoryExpression) ||
      !(store.src instanceof ConstantExpression) ||
      !(load instanceof AssignExpression) ||
      !(load.src instanceof MemoryExpression) ||
      store.dst.memref.base?.name !== "rsp" || store.dst.memref.offset !== -8 ||
      load.src.memref.base?.name !== "rsp" || load.src.memref.offset !== 0 ||
      store.dst.memref.index || load.src.memref.index ||
      store.dst.integer?.bits !== 64 || load.src.integer?.bits !== 64
    ) return;
    const range: AddrRange = [pop.addr, pop.endAddr];
    push.sourceStatement = new BlockNode([push.addr, push.endAddr]);
    pop.sourceStatement = new AssignmentNode(
      range,
      new VarRefExpr(range, dst.name, TypeInfo.integer(64)),
      new ConstExpr(range, store.src.constant.value, TypeInfo.integer(64)),
    );
    this.replaced.push(push, pop);
  }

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
    for (const inst of this.replaced) delete inst.sourceStatement;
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
      for (const [index, inst] of block.instructions.entries()) {
        if (consumed.has(inst.addr)) continue;
        if (inst.mnemonic === "pop" && index > 0) {
          const prev = block.instructions[index - 1];
          if (!consumed.has(prev.addr)) this.immediatePop(prev, inst);
        }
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
