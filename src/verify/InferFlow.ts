import { comparisonOps } from "./BranchInference.ts";
import { constantReturn } from "./EarlyReturns.ts";
import type { Contract } from "./Contract.ts";
import type { ReadFlow } from "./ReadFlow.ts";

// Walk the path that skips each immediate return. A taken branch may also
// point backwards to a previously seen return block shared by two tests.
export function inferFlow(
  code: ReadonlyMap<number, number>,
  entry: number,
): Contract | undefined {
  const steps: ReadFlow["steps"] = [];
  const regs = Array.from({ length: 31 }, (_, i) => "x" + i);
  let reads = 0, returns = 0;
  let dispatch = false;
  // Expressions are immutable, so the width fact follows a copied value.
  const words = new Set<string>();
  const low = (s: string) => words.has(s) ? s : "(" + s + " & 0xffffffff)";

  let cmp: [string, string] | undefined;
  function guard(cc: number) {
    if (!cmp || !comparisonOps[cc]) return;
    return cmp[0] + " " + comparisonOps[cc] + " " + cmp[1];
  }
  let pc = entry;
  for (let count = 0; count < 96; count++, pc += 4) {
    const w = code.get(pc);
    if (w === undefined) return;
    const rd = w & 31, rn = (w >>> 5) & 31, rm = (w >>> 16) & 31;
    const match = (mask: number, value: number) => ((w & mask) >>> 0) === value;
    if (w >>> 26 === 5) {
      const dest = pc + ((w << 6) >> 6) * 4;
      if (!reads || (!returns && !dispatch) || code.has(dest)) return;
      const args: string[] = [];
      for (let i = 0; i < 8 && regs[i] !== "x" + i; i++) args.push(regs[i]);
      if (!args.length && dispatch) args.push("x0");
      if (!args.length) return;
      return {
        arch: "aarch64",
        bits: 64,
        flow: { steps, tail: { target: "0x" + dest.toString(16), args } },
      };
    }
    if (match(0xffe0fc1f, 0xeb00001f) && rn !== 31 && rm !== 31) {
      cmp = [regs[rn], regs[rm]];
    } else if (
      match(0xfffffc1f, 0x7100001f) && rn !== 31 &&
      regs[rn] === "m" + (reads - 1)
    ) {
      const last = steps.at(-1);
      if (!last || !("read" in last) || last.bits !== 32) return;
      cmp = [regs[rn], "0"];
    } else if (match(0xff000010, 0x54000000)) {
      const dest = pc + ((w << 8) >> 13) * 4;
      const skip = dest === pc + 12 &&
        constantReturn(code, pc + 4) !== undefined;
      const w0 = constantReturn(code, skip ? pc + 4 : dest),
        when = guard((w & 15) ^ (skip ? 1 : 0));
      if (w0 === undefined || !when) return;
      steps.push({ when, w0 });
      returns++;
      if (skip) pc += 8;
    } else if ((w & 0xfeffffe0) === 0x34000040 && rd !== 31) {
      const jump = code.get(pc + 4);
      if (jump === undefined || jump >>> 26 !== 5) return;
      const dest = pc + 4 + ((jump << 6) >> 6) * 4;
      if (code.has(dest) || regs[0] !== "x0") return;
      const when = low(regs[rd]) + ((w & 0x01000000) ? " == 0" : " != 0");
      steps.push({
        when,
        tail: { target: "0x" + dest.toString(16), args: ["x0"] },
      });
      dispatch = true;
      pc += 4;
      continue;
    } else if (rd === 31) return;
    else if (match(0xffe0fc00, 0x2a000000) && rn !== 31 && rm !== 31) {
      regs[rd] = "(" + low(regs[rn]) + " | " + low(regs[rm]) + ")";
      words.add(regs[rd]);
    } else if (match(0xffe0ffe0, 0xaa0003e0) && rm !== 31) {
      regs[rd] = regs[rm];
    } else if ((w >>> 22 === 0x3e5 || w >>> 22 === 0x2e5) && rn !== 31) {
      if (reads >= 16) return;
      const bits = w >>> 22 === 0x3e5 ? 64 : 32;
      const offset = (w >>> 10 & 4095) * bits / 8;
      steps.push({ read: regs[rn] + (offset ? " + " + offset : ""), bits });
      regs[rd] = "m" + reads++;
      if (bits === 32) words.add(regs[rd]);
    } else if (match(0x9f000000, 0x90000000)) {
      const imm = ((w >>> 5) & 0x7ffff) * 4 + ((w >>> 29) & 3);
      regs[rd] = "0x" +
        (pc - pc % 4096 + ((imm << 11) >> 11) * 4096).toString(16);
    } else if (match(0xffc00000, 0x91000000) && rn !== 31) {
      regs[rd] = "(" + regs[rn] + " + " + ((w >>> 10) & 4095) + ")";
    } else if (match(0xffe00c00, 0x9a800000) && rn !== 31 && rm !== 31) {
      const test = guard((w >>> 12) & 15);
      if (!test) return;
      regs[rd] = `((${test}) ? ${regs[rn]} : ${regs[rm]})`;
    } else return;
    if ((regs[rd]?.length ?? 0) > 1024) return;
  }
}
