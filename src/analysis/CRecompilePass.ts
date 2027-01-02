import type { ExprNode } from "../ast/HighLevelAST.ts";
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
  someIRExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { stackLiteral } from "../arch/Instructions.ts";
import { mayAlias, sameStorage } from "../ir/Storage.ts";
import type { ExprMapper } from "../structurer/ExprMapper.ts";

/** Extra evidence used only when preparing C for recompilation. Collect it
 * before call recovery expands stack addresses and folds register copies. */
export class CRecompilePass {
  readonly byteCopies = new Set<IRInstruction>();
  readonly stackObjects = new Map<IRExpression, ExprNode>();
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
        const read = someIRExpression(
          assign?.src ?? effect,
          (expr) =>
            expr instanceof MemoryExpression &&
            arch.isStackPointer(expr.memref.base?.name) &&
            mayAlias(slot, expr.memref, arch),
        );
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

  /** Only previously unannotated instructions are eligible for capture. */
  restore(): void {
    for (const { inst, expr, exprs } of this.replaced) {
      inst.expr = expr;
      inst.exprs = exprs;
      delete inst.sourceStatement;
    }
    this.replaced.length = 0;
  }

  apply(
    blocks: readonly IRBasicBlock[],
    consumed: ReadonlySet<number>,
    expressions: ExprMapper,
  ): void {
    for (const block of blocks) {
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
