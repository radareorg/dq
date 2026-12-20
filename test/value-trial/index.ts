import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  IROpcode,
  RegisterExpression,
} from "../../src/ir/IR.ts";
import { arch } from "./pair.ts";

// Project only whole ARM64 GPRs. Null kills a value, a string copies a
// register, and a number is a literal. Everything else fails closed.
export type Atom = string | number;
type Write = { at: number; dst: string; src: Atom | null };
export function writes(block: IRBasicBlock) {
  const log: Write[] = [];
  for (const [at, i] of block.instructions.entries()) {
    const effects = instructionExprs(i);
    if (
      i.unlifted?.length || instructionHasStateBarrier(i) ||
      i.syscallClobbers || i.opcode === IROpcode.Cmov ||
      (!effects.length && !i.isCall() && i.opcode !== IROpcode.Nop)
    ) {
      log.push({ at, dst: "*", src: null });
      continue;
    }
    if (i.isCall()) {
      for (
        const dst of ["x0", "x1", "x2", "x3"]
      ) {
        if (!arch.isPreservedByCall(i, dst)) log.push({ at, dst, src: null });
      }
    }
    for (const e of effects) {
      if (!(e instanceof AssignExpression)) {
        log.push({ at, dst: "*", src: null });
        continue;
      }
      if (!(e.dst instanceof RegisterExpression)) continue;
      const name = e.dst.register.name;
      const dst = arch.canonicalRegister(name) ?? name;
      if (!/^x[0-3]$/.test(dst)) continue;
      let src: Atom | null = null;
      if (arch.registerWriteDefines(name, dst)) {
        if (e.src instanceof ConstantExpression) {
          const n = Number(e.src.constant.value);
          if (Number.isSafeInteger(n) && n >= 0 && n <= 0x7fffffff) src = n;
        } else if (
          e.src instanceof RegisterExpression && name === dst &&
          /^x[0-3]$/.test(e.src.register.name)
        ) src = e.src.register.name;
      }
      log.push({ at, dst, src });
    }
  }
  return log;
}
export function index(fn: IRFunction) {
  const logs = new Map<
    IRBasicBlock,
    Map<string, (Write & { order: number })[]>
  >();
  for (const b of fn.basicBlocks.values()) {
    const log = new Map<string, (Write & { order: number })[]>();
    logs.set(b, log);
    for (const [order, w] of writes(b).entries()) {
      for (const n of w.dst === "*" ? ["x0", "x1", "x2", "x3"] : [w.dst]) {
        if (!log.has(n)) log.set(n, []);
        log.get(n)!.push({ ...w, order });
      }
    }
  }
  return (b: IRBasicBlock, before: number, name: string) => {
    let order = Infinity;
    const log = logs.get(b)!;
    let v: Atom | null = name;
    while (typeof v === "string") {
      const list = log.get(v);
      if (!list) break;
      let lo = 0, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid].at < before && list[mid].order < order) lo = mid + 1;
        else hi = mid;
      }
      if (!lo) break;
      const w = list[lo - 1];
      v = w.src;
      order = w.order;
    }
    return v;
  };
}
