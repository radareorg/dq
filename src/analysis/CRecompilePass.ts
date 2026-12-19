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
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IRConstant,
  type IRExpression,
  type IRInstruction,
  IRMemoryRef,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  walkIRExpression,
} from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { stackLiteral } from "../arch/Instructions.ts";
import { mayAlias, sameStorage } from "../ir/Storage.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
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
  private readonly replaced: Array<{
    inst: IRInstruction;
    expr?: IRExpression;
    exprs?: IRExpression[];
  }> = [];

  constructor(
    private readonly arch: ArchModel,
    private readonly retainedStackEffects: Set<number>,
  ) {}

  // Statement overrides alone leave return and argument scans reading the
  // lifter temporary whose definition was just suppressed.
  private replace(inst: IRInstruction, effect?: AssignExpression): void {
    this.replaced.push({ inst, expr: inst.expr, exprs: inst.exprs });
    inst.expr = effect;
    delete inst.exprs;
    if (!effect) inst.sourceStatement = null;
  }

  /** One adjacent pair reserves a slot, transfers a constant and releases it.
   * Offsets are relative to the stack pointer at each access. */
  private stackConstant(block: IRBasicBlock, index: number): void {
    const first = block.instructions[index - 1],
      second = block.instructions[index];
    const transfer = stackLiteral(first, second, this.arch);
    if (!transfer?.balanced) return;
    const { slot, bits, result, value } = transfer;
    const released = Object.assign(new IRMemoryRef(), slot, {
      offset: -bits / 8,
    });
    if (this.readAfterRelease(block, index, released)) {
      this.retainedStackEffects.add(first.addr);
      this.retainedStackEffects.add(second.addr);
      return;
    }
    const raw = BigInt.asIntN(bits, value);
    const literal = Number.isSafeInteger(Number(raw)) ? Number(raw) : raw;
    const constant = new IRConstant(literal, bits, TypeInfo.integer(bits));
    this.replace(first);
    this.replace(
      second,
      new AssignExpression(result, new ConstantExpression(constant)),
    );
  }

  // A later load below the restored SP can still observe the store. Stop
  // at a full overwrite or the next change of stack coordinates.
  private readAfterRelease(
    block: IRBasicBlock,
    index: number,
    slot: IRMemoryRef,
  ): boolean {
    const arch = this.arch;
    for (let i = index + 1; i < block.instructions.length; i++) {
      const inst = block.instructions[i];
      if (inst.isCall()) break;
      for (const effect of instructionExprs(inst)) {
        const assign = effect instanceof AssignExpression ? effect : undefined;
        let read = false;
        walkIRExpression(assign?.src ?? effect, {
          visitExpression(expr) {
            if (
              expr instanceof MemoryExpression &&
              arch.isStackPointer(expr.memref.base?.name) &&
              mayAlias(slot, expr.memref, arch)
            ) read = true;
          },
        });
        if (read) return true;
        const dst = assign?.dst;
        if (
          dst instanceof RegisterExpression &&
            arch.isStackPointer(dst.register.name) ||
          dst instanceof MemoryExpression && sameStorage(slot, dst.memref, arch)
        ) return false;
      }
    }
    return false;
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
    for (const { inst, expr, exprs } of this.replaced) {
      inst.expr = expr;
      inst.exprs = exprs;
      delete inst.sourceStatement;
    }
    this.replaced.length = 0;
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
        if (index > 0 && !consumed.has(block.instructions[index - 1].addr)) {
          this.stackConstant(block, index);
        }
        if (inst.isCall() || inst.tailCall) {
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
