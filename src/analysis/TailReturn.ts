import { extractMnemonic } from "../arch/Instructions.ts";
import type { FunctionInfo, InstructionInfo } from "../r2/RadareInterface.ts";

// A tail call forwards the result ABI, even when the caller reshuffles
// arguments or makes earlier calls. Do not copy the destination signature.
export function tailPointerReturn(
  first: FunctionInfo,
  body: (address: number, count: number) => InstructionInfo[],
  lookup: (address: number) => FunctionInfo | undefined,
  declaredReturn: (fn: FunctionInfo) => string | undefined,
): string | undefined {
  const visited = new Set<number>();
  let fn: FunctionInfo | undefined = first;
  while (fn && !visited.has(fn.addr) && visited.size < 4) {
    if (
      !first.callconv || first.callconv === "unknown" ||
      fn.callconv !== first.callconv ||
      fn.attributes?.interrupt || fn.attributes?.noreturn
    ) return;
    if (fn.name.startsWith("sym.imp.")) {
      const type = declaredReturn(fn);
      return type && /\*$/.test(type.trim()) ? type : undefined;
    }
    if (
      !fn.name.startsWith("fcn.") || fn.size <= 0 || fn.size > 96 ||
      declaredReturn(fn)
    ) return;
    visited.add(fn.addr);
    const end = fn.addr + fn.size;
    let next = fn.addr, tail: number | undefined;
    for (const op of body(fn.addr, 24)) {
      if (
        op.addr !== next || !op.size || op.size < 0 || op.delay ||
        op.opex?.packet || op.cond && op.cond !== "al"
      ) return;
      next += op.size;
      if (next === end) {
        if (
          op.type !== "jmp" || op.fail !== undefined ||
          !/^(?:jmp|b|b\.w)$/.test(extractMnemonic(op)) ||
          op.jump === undefined || op.jump >= fn.addr && op.jump < end
        ) return;
        tail = op.jump;
        break;
      }
      if (
        op.regs_write?.some((reg) => /^(?:pc|r15)$/.test(reg)) &&
        op.type !== "call" && /^(?:arm|aapcs)/.test(first.callconv)
      ) return;
      if (
        next > end || op.jump !== undefined && op.type !== "call" ||
        op.fail !== undefined && op.fail !== next ||
        !/^(?:nop|mov|load|store|lea|push|rpush|pop|add|sub|and|or|xor|call|cast|shl|shr|sar)$/
            .test(op.type ?? "") &&
          !/^endbr(?:32|64)$/.test(extractMnemonic(op))
      ) return;
    }
    if (tail === undefined) return;
    fn = lookup(tail);
    if (fn?.addr !== tail) return;
  }
}
