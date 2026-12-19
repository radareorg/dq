import type { FunctionCFG } from "../r2/RadareInterface.ts";

// Clang can specialize a local variadic reduction and remove the named
// argument entirely. Verify va_start at the incoming SP, the va_arg stride,
// and the entire countdown before using its bound as the missing count.
export function countedStackVarargs(
  cfg: FunctionCFG,
  slotBytes: number,
): number | undefined {
  if (slotBytes !== 8 || cfg.blocks.length !== 3) return;
  const [entry, loop, exit] = cfg.blocks;
  if (
    entry.ops.length !== 5 || loop.ops.length !== 7 || exit.ops.length !== 2 ||
    loop.ops[6].jump !== loop.addr || loop.ops[6].addr + 4 !== exit.addr ||
    entry.ops[4].addr + 4 !== loop.addr
  ) return;
  const ops = cfg.blocks.flatMap((b) =>
    b.ops.map((i) =>
      (i.opcode ?? "").replace(/#/g, "").replace(
        /0x[\da-f]+/gi,
        (n) => String(Number(n)),
      )
        .split(/[,\s]+/).join(" ")
    )
  );
  const frame = ops[0].match(/^sub sp sp (\d+)$/)?.[1];
  const start = ops[2].match(/^add (x\d+) sp (\d+)$/);
  const slot = ops[3].match(/^str (x\d+) \[sp (\d+)\]$/);
  const count = ops[4].match(/^mov w(\d+) (\d+)$/);
  const load = ops[5].match(/^ldr x(\d+) \[sp (\d+)\]$/);
  const advance = ops[6].match(/^add x(\d+) x(\d+) 8$/);
  if (
    !frame || !start || !slot || !count || !load || !advance ||
    Number(frame) % 16 || start[2] !== frame || slot[1] !== start[1] ||
    Number(slot[2]) + 8 > Number(frame) || slot[2] !== load[2] ||
    advance[2] !== load[1]
  ) return;
  const counter = count[1], cursor = load[1], next = advance[1];
  if (
    new Set(["0", counter, cursor, next]).size !== 4 || start[1] === "x0" ||
    ops[1] !== "mov w0 0" || ops[7] !== `str x${next} [sp ${slot[2]}]` ||
    ops[8] !== `ldr w${cursor} [x${cursor}]` ||
    ops[9] !== `add w0 w${cursor} w0` ||
    ops[10] !== `subs w${counter} w${counter} 1` ||
    !ops[11].startsWith("b.ne ") || ops[12] !== `add sp sp ${frame}` ||
    ops[13] !== "ret"
  ) return;
  return Number(count[2]);
}
