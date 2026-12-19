import type { ArchModel } from "../arch/ArchUtils.ts";
import type { FunctionCFG, FunctionConvention } from "../r2/RadareInterface.ts";
import { EsilParser } from "../r2/esil.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";

export interface ThunkTarget {
  name: string;
  address?: number;
  slot?: number;
  chain: number[];
}

type Value = { address: number } | { slot: number };

/** Only a sole program-counter write can finish a transparent transfer. */
export function transparentTransfer(
  effects: readonly IRExpression[],
  arch: ArchModel,
): IRExpression | undefined {
  const write = effects[0];
  return effects.length === 1 && write instanceof AssignExpression &&
      write.dst instanceof RegisterExpression &&
      arch.isProgramCounter(write.dst.register.name)
    ? write.src
    : undefined;
}

/** Prove target-only setup: argument, frame and preserved state must survive. */
export function transparentThunkTarget(
  cfg: FunctionCFG,
  arch: ArchModel,
  cc?: FunctionConvention | null,
): Value | undefined {
  if (cfg.blocks.length !== 1) return;
  const ops = cfg.blocks[0].ops;
  if (!ops.length || ops.length > 8 || ops.some((op) => op.delay)) return;
  const last = ops.at(-1)!;
  if (!/^(?:jmp|ujmp|rjmp|ijmp|irjmp|mjmp)$/.test(last.type ?? "")) return;
  const inputs = [
    ...arch.getArgumentRegisters(),
    ...cc?.args ?? [],
    ...Object.values(cc?.roles ?? {}),
    ...[cc?.self, cc?.error, cc?.ret].filter((r): r is string => !!r),
  ];
  const values = new Map<string, Value>();
  const key = (reg: string) => arch.canonicalRegister(reg) ?? reg;
  const parser = new EsilParser(
    arch.getRegisterSizes(),
    arch.programCounterName(),
  );
  const validAddress = (value: number | undefined): value is number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0;
  const evaluate = (expr: IRExpression, end: number): Value | undefined => {
    if (expr instanceof ConstantExpression) {
      const address = Number(expr.constant.value);
      return validAddress(address) ? { address } : undefined;
    }
    if (expr instanceof RegisterExpression) {
      return arch.isProgramCounter(expr.register.name)
        ? { address: end }
        : values.get(key(expr.register.name));
    }
    if (expr instanceof BinaryOpExpression && ["+", "-"].includes(expr.op)) {
      const left = evaluate(expr.left, end), right = evaluate(expr.right, end);
      if (left && "address" in left && right && "address" in right) {
        const address = expr.op === "+"
          ? left.address + right.address
          : left.address - right.address;
        return validAddress(address) ? { address } : undefined;
      }
    }
    if (expr instanceof MemoryExpression) {
      const memory = expr.memref;
      if (memory.index || memory.addressMask !== undefined) return;
      const base = memory.base
        ? evaluate(new RegisterExpression(memory.base), end)
        : { address: 0 };
      if (
        base && "address" in base && validAddress(base.address + memory.offset)
      ) return { slot: base.address + memory.offset };
    }
    return;
  };
  for (const op of ops.slice(0, -1)) {
    if (
      op.type === "nop" || /^(?:endbr32|endbr64|nop)\b/.test(op.opcode ?? "")
    ) continue;
    if (!/^(?:lea|add|load|mov)$/.test(op.type ?? "") || !op.esil) return;
    const effects = parser.parseAll(op.esil, op.addr);
    if (parser.unliftedTokens.length || !effects.length) return;
    for (const effect of effects) {
      if (
        !(effect instanceof AssignExpression) ||
        !(effect.dst instanceof RegisterExpression)
      ) return;
      const reg = effect.dst.register.name;
      if (
        arch.isStackBase(reg) || arch.isProgramCounter(reg) ||
        arch.isLinkRegister(reg) || arch.isCalleeSavedRegister(reg) ||
        inputs.some((input) => arch.sameRegister(input, reg))
      ) return;
      const value = evaluate(effect.src, op.addr + (op.size ?? 0));
      if (!value) return;
      values.set(key(reg), value);
    }
  }
  let result: Value | undefined;
  if (last.esil) {
    const source = transparentTransfer(
      parser.parseAll(last.esil, last.addr),
      arch,
    );
    if (!source || parser.unliftedTokens.length) return;
    result = evaluate(source, last.addr + (last.size ?? 0));
    if (
      validAddress(last.jump) &&
      (!result || !("address" in result) || result.address !== last.jump)
    ) return;
  } else if (last.type === "jmp" && validAddress(last.jump)) {
    result = { address: last.jump };
  }
  if (
    result && "address" in result &&
    cfg.blocks.some((bb) =>
      result.address >= bb.addr && result.address < bb.addr + (bb.size ?? 0)
    )
  ) return;
  return result;
}
