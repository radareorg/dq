import { armSystemEffect } from "./ArmSystem.ts";
import { extractMnemonic } from "../arch/Instructions.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

type Host = Pick<
  Radare2Interface,
  "getIncomingDirectCallsAt" | "getFunctionAt" | "getOpsAt"
>;

// Follow a live R0 through ARM wrappers that immediately restore the
// caller's PC. A return only discharges the obligation when all direct
// callers of its owner discard the forwarded value too.
export function discardedThroughArmReturns(
  host: Host,
  from: number,
  entry: number,
) {
  if (!host.getFunctionAt || !host.getOpsAt || !host.getIncomingDirectCallsAt) {
    return false;
  }
  const work = [{ site: from, target: entry, depth: 0 }];
  let remaining = 192, overwrites = 0, returns = 0;
  const visited = new Set<number>();
  while (work.length) {
    const { site, target, depth } = work.pop()!;
    if (visited.has(site) || depth > 4 || visited.size >= 16) return false;
    visited.add(site);
    const call = host.getOpsAt(site, 1)[0];
    if (
      !call || call.addr !== site || !call.size || call.type !== "call" ||
      call.jump !== target ||
      call.delay || call.cond && call.cond !== "al" ||
      extractMnemonic(call) !== "bl"
    ) return false;
    const ops = new Map<number, InstructionInfo>();
    const pending = [site + call.size];
    const seen = new Set<number>();
    let forwarded = false;
    let killed = false;
    while (pending.length) {
      const addr = pending.pop()!;
      if (seen.has(addr)) continue;
      seen.add(addr);
      if (--remaining < 0) return false;
      if (!ops.has(addr)) {
        for (const o of host.getOpsAt(addr, 12)) ops.set(o.addr, o);
      }
      const op = ops.get(addr);
      if (
        !op || !op.size || op.delay || op.opex?.packet || !op.regs_read ||
        !op.regs_write ||
        op.regs_read.includes("r0")
      ) return false;
      const mnemonic = extractMnemonic(op).replace(/\.w$/, "");
      if (op.type === "cjmp" || op.type === "jmp") {
        if (
          !/^b(?:eq|ne|hi|ls|lo|hs|cs|cc|lt|gt|le|ge|mi|pl|vs|vc)?$/.test(
            mnemonic,
          ) ||
          op.jump === undefined || op.type === "jmp" && mnemonic !== "b"
        ) return false;
        pending.push(op.jump);
        if (op.type === "cjmp") pending.push(addr + op.size);
        continue;
      }
      if (op.cond && op.cond !== "al") return false;
      if (op.type === "ret") {
        if (
          !["pop", "ldr", "bx"].includes(mnemonic) ||
          op.regs_write.includes("r0")
        ) return false;
        const owner = host.getFunctionAt(site);
        if (
          !owner || owner.addr === target ||
          host.getFunctionAt(addr)?.addr !== owner.addr
        ) return false;
        if (!forwarded) {
          const callers = host.getIncomingDirectCallsAt(owner.addr, true);
          if (!callers.length) return false;
          for (const caller of callers) {
            work.push({ site: caller, target: owner.addr, depth: depth + 1 });
          }
          returns++;
          forwarded = true;
        }
        continue;
      }
      if (
        !/^(?:movs?|movw|mvn|adds?|subs?|and|orr|ldrb?|ldrh|strb?|strh|cmp|cmn|tst|nop)$/
          .test(mnemonic) && !armSystemEffect(op)
      ) return false;
      if (op.regs_write.includes("pc") || op.esil?.includes("?{")) return false;
      const args = op.opex?.operands;
      const write = op.regs_write.includes("r0");
      if (
        !args || args.some((x, i) =>
          x.base === "r0" || x.index === "r0" ||
          x.value === "r0" && (i !== 0 || !write)
        )
      ) return false;
      if (write) {
        if (
          !/^(?:movs?|movw|mvn|ldrb?|ldrh)$/.test(mnemonic) ||
          args[0]?.value !== "r0"
        ) return false;
        killed = true;
        overwrites++;
      } else pending.push(addr + op.size);
    }
    if (!killed && !forwarded) return false;
  }
  return returns > 0 && overwrites > 0;
}
