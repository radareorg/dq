import type { FunctionCFG } from "../r2/RadareInterface.ts";

// GCC -fzero-call-used-regs=all clears the x87 stack, then the volatile
// integer and SSE banks. A live result is explicitly excluded, even when
// the function returns a constant zero. Require a complete bank on every
// exit before interpreting RAX as scratch.
const volatile = new Set([
  "edx",
  "ecx",
  "esi",
  "edi",
  "r8d",
  "r9d",
  "r10d",
  "r11d",
  ...Array.from({ length: 16 }, (_, i) => `xmm${i}`),
]);

/** Projection for signature inference only. Keep the actual clears in IR. */
export function sysvScrub(cfg: FunctionCFG) {
  const blocks = [];
  let exits = 0, clearsResult = true;
  for (const block of cfg.blocks) {
    const ops = block.ops;
    const ret = ops.at(-1);
    if (block.succs.length) {
      if (ret?.type === "ret") return;
      blocks.push(block);
      continue;
    }
    if (ret?.type !== "ret" || ret.bytes !== "c3") return;
    let start = ops.length - 1;
    const seen = new Set<string>();
    while (start > 0) {
      const match = /^(p?xor)\s+(\w+),\s*\2$/.exec(ops[start - 1].opcode ?? "");
      if (!match) break;
      const [, op, reg] = match;
      if (
        (op === "pxor") !== reg.startsWith("xmm") ||
        (!volatile.has(reg) && reg !== "eax") || seen.has(reg)
      ) return;
      seen.add(reg);
      start--;
    }
    if (seen.size !== volatile.size + Number(seen.has("eax"))) return;
    for (const bytes of ["ddd8", "d9ee"]) {
      for (let i = 0; i < 8; i++) {
        if (ops[--start]?.bytes !== bytes) return;
      }
    }
    exits++;
    clearsResult &&= seen.has("eax");
    blocks.push({ ...block, ops: [...ops.slice(0, start), ret] });
  }
  if (exits) return { body: { ...cfg, blocks }, clearsResult };
}
