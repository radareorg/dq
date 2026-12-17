import type { ExprNode, VariableDeclNode } from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  instructionExprs,
  type IRBasicBlock,
  type IRExpression,
  type IRInstruction,
  RegisterExpression,
} from "../ir/IR.ts";
import type { ExprMapper } from "../structurer/ExprMapper.ts";
import type { InstructionMapper } from "../structurer/InstructionMapper.ts";

/** Extra evidence used only when preparing C for recompilation. Collect it
 * before call recovery expands stack addresses and folds register copies. */
export class CRecompilePass {
  readonly byteCopies = new Set<IRInstruction>();
  readonly stackObjects = new Map<IRExpression, ExprNode>();
  readonly declarations: VariableDeclNode[] = [];

  apply(
    blocks: readonly IRBasicBlock[],
    consumed: ReadonlySet<number>,
    expressions: ExprMapper,
    instructions: InstructionMapper,
  ): this {
    for (const block of blocks) {
      const branch = block.instructions.at(-1);
      if (branch && !consumed.has(branch.addr)) {
        const predicate = instructions.captureLoopComparison(block);
        if (predicate) this.declarations.push(predicate);
      }
      for (const inst of block.instructions) {
        if (consumed.has(inst.addr)) continue;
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
    return this;
  }
}
