import type { ArchModel } from "../arch/ArchUtils.ts";
import type { ExprNode } from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRInstruction,
  IROpcode,
  IROperand,
  IRRegister,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type {
  CallableCallFact,
  CallableParameterType,
  CallSiteFact,
} from "../structurer/CallSiteFact.ts";
import type { CallSiteSnapshot } from "./CallSiteAnalyzer.ts";
import type { LocatedFunctionParameter } from "./FunctionParameterStorage.ts";

/** ABI adapters may reconstruct an invocation only from explicit provenance. */
export interface CallableRecoveryContext {
  r2?: Radare2Interface;
  arch: ArchModel;
  currentInsts: readonly IRInstruction[];
  instructionBlocks?: ReadonlyMap<number, number>;
  basicBlocks?: ReadonlyMap<number, IRBasicBlock>;
  currentFunctionName?: string;
  currentFunctionParams?: ReadonlyArray<
    LocatedFunctionParameter<CallableParameterType>
  >;
  argSnapshots?: ReadonlyMap<number, CallSiteSnapshot>;
  fact: Readonly<CallSiteFact>;
  machineArgs: readonly ExprNode[];
  mapExpr(expression: IRExpression, at: IRInstruction): ExprNode;
  mapOperand(operand: IROperand, at: IRInstruction): ExprNode;
}

export type CallableAdapter = (
  ctx: CallableRecoveryContext,
  call: IRInstruction,
) => CallableCallFact | undefined;

/**
 * Freeze a register value at a callsite, following only proved same-width
 * definitions. Memory reads, conditional writes and unknown effects are not
 * snapshots and cannot justify dropping ABI arguments.
 */
export function recoverCallableRegister(
  ctx: CallableRecoveryContext,
  register: string,
  before: IRInstruction,
): IRExpression | undefined {
  const beforeIndex = ctx.currentInsts.indexOf(before);
  if (beforeIndex < 0) return undefined;
  const blockAddress = ctx.instructionBlocks?.get(before.addr);
  const entryAllowed = ctx.basicBlocks
    ? blockAddress !== undefined &&
      ctx.basicBlocks.get(blockAddress)?.predecessors.size === 0
    : !ctx.currentInsts.some((inst) => inst.isJump());
  const boundary = (inst: IRInstruction): boolean =>
    !!inst.unlifted?.length || instructionHasStateBarrier(inst) ||
    inst.isCall() || inst.isJump() || inst.isReturn() ||
    (ctx.instructionBlocks !== undefined &&
      (blockAddress === undefined ||
        ctx.instructionBlocks.get(inst.addr) !== blockAddress));
  const overlaps = (left: string, right: string): boolean =>
    ctx.arch.overlappingRegisters(left).has(right);
  const destination = (effect: IRExpression): string | undefined => {
    if (!(effect instanceof AssignExpression)) return undefined;
    const dst = effect.dst as unknown;
    return dst instanceof RegisterExpression
      ? dst.register.name
      : dst instanceof IRRegister
      ? dst.name
      : undefined;
  };
  const mayWrite = (effect: IRExpression, name: string): boolean => {
    if (effect instanceof ConditionalEffectExpression) {
      return [...effect.whenTrue, ...effect.whenFalse].some((branch) =>
        mayWrite(branch, name)
      );
    }
    const written = destination(effect);
    return written !== undefined && overlaps(name, written);
  };
  const freeze = (
    value: IRExpression,
    at: number,
    limit: number,
    depth: number,
  ): IRExpression | undefined => {
    if (depth > 64) return undefined;
    if (value instanceof ConstantExpression) return value;
    if (value instanceof RegisterExpression) {
      if (value.register.entry) return value;
      if (value.register.readAt !== undefined) return undefined;
      return resolve(value.register.name, at, limit, depth + 1);
    }
    if (value instanceof UnaryOpExpression) {
      const operand = freeze(value.operand, at, limit, depth + 1);
      return operand ? new UnaryOpExpression(value.op, operand) : undefined;
    }
    if (value instanceof BinaryOpExpression) {
      const left = freeze(value.left, at, limit, depth + 1);
      const right = freeze(value.right, at, limit, depth + 1);
      return left && right
        ? new BinaryOpExpression(value.op, left, right)
        : undefined;
    }
    if (value instanceof ConversionExpression) {
      const input = freeze(value.value, at, limit, depth + 1);
      const size = value.size
        ? freeze(value.size, at, limit, depth + 1)
        : undefined;
      return input && (!value.size || size)
        ? new ConversionExpression(value.operation, input, size)
        : undefined;
    }
    return undefined;
  };
  const resolve = (
    name: string,
    at: number,
    limit: number,
    depth: number,
  ): IRExpression | undefined => {
    if (depth > 64) return undefined;
    if (ctx.arch.isZeroRegister(name)) {
      return new ConstantExpression(
        new IRConstant(0, ctx.arch.registerBitWidth(name)),
      );
    }
    for (let index = at; index >= 0; index--) {
      const inst = ctx.currentInsts[index];
      if (boundary(inst)) return undefined;
      const effects = instructionExprs(inst);
      for (
        let effectIndex =
          Math.min(index === at ? limit : effects.length, effects.length) - 1;
        effectIndex >= 0;
        effectIndex--
      ) {
        const effect = effects[effectIndex];
        if (!mayWrite(effect, name)) continue;
        if (!(effect instanceof AssignExpression)) return undefined;
        const dst = destination(effect)!;
        // A narrow/shifted view cannot supply a complete pointer-sized value.
        if (
          !ctx.arch.registerWriteDefines(dst, name) ||
          ctx.arch.registerBitWidth(dst) !== ctx.arch.registerBitWidth(name)
        ) return undefined;
        if (
          effect.src instanceof RegisterExpression &&
          ctx.arch.registerBitWidth(effect.src.register.name) !==
            ctx.arch.registerBitWidth(dst)
        ) return undefined;
        return freeze(effect.src, index, effectIndex, depth + 1);
      }
      if (
        !effects.length && inst.opcode !== IROpcode.Cmp &&
        inst.operands[0] instanceof IRRegister &&
        overlaps(name, inst.operands[0].name)
      ) {
        if (inst.opcode !== IROpcode.Assign) return undefined;
        const dst = inst.operands[0];
        if (
          !ctx.arch.registerWriteDefines(dst.name, name) ||
          dst.size !== ctx.arch.registerBitWidth(name)
        ) return undefined;
        const source = inst.operands[1];
        if (source instanceof IRRegister && source.size !== dst.size) {
          return undefined;
        }
        return source instanceof IRRegister
          ? freeze(new RegisterExpression(source), index, 0, depth + 1)
          : source instanceof IRConstant
          ? new ConstantExpression(source)
          : undefined;
      }
      if (inst.opcode === IROpcode.Invalid && !effects.length) return undefined;
    }
    if (!entryAllowed) return undefined;
    const entry = new IRRegister(name, ctx.arch.registerBitWidth(name));
    entry.entry = true;
    return new RegisterExpression(entry);
  };
  return resolve(register, beforeIndex - 1, Number.MAX_SAFE_INTEGER, 0);
}
