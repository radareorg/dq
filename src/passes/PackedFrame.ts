import type { IRBasicBlock, IRFunction, IRInstruction } from "../ir/IR.ts";

export type FrameAccess =
  | "open"
  | "alias"
  | "close"
  | "fill"
  | "store"
  | "load"
  | "pair";
export interface PackedFrame {
  length: number;
  accesses: Map<IRInstruction, FrameAccess>;
}

function operands(i: IRInstruction) {
  return i.opex?.operands ?? [];
}

function canonical(r: unknown) {
  return String(r).replace(/^w(\d+)$/, "x$1").replace(/^e/, "r").replace(
    /^(r\d+)d$/,
    "$1",
  );
}

function writes(i: IRInstruction, r: string) {
  if (["cmp", "tst", "test", "str", "stp", "nop"].includes(i.mnemonic ?? "")) {
    return false;
  }
  const [d, s] = operands(i);
  return d?.type === "reg" && canonical(d.value) === r ||
    i.mnemonic === "ldp" && canonical(s?.value) === r;
}

// Require one full traversal. The store or load precedes the only step,
// and the loop compares that updated counter against the exact end.
function traversal(
  b: IRBasicBlock,
  at: IRInstruction,
  r: string,
  step: number,
  end: number,
  prior: IRInstruction[],
) {
  if (!b.successors.has(b) || step <= 0 || end % step !== 0) return false;
  const init = prior.slice().reverse().find((i) => writes(i, r));
  if (!init) return false;
  const [d, s] = operands(init);
  if (
    !(init.mnemonic === "mov" && (s?.value === "xzr" || s?.value === 0) ||
      init.mnemonic === "xor" && d.value === s?.value)
  ) return false;
  const insts = b.instructions, updates = insts.filter((i) => writes(i, r));
  if (updates.length !== 1 || insts.indexOf(updates[0]) <= insts.indexOf(at)) {
    return false;
  }
  const update = updates[0], args = operands(update);
  if (
    !(update.mnemonic === "inc" && step === 1 ||
      update.mnemonic === "add" && args.at(-1)?.value === step &&
        !args.at(-1)?.shift && (args.length === 2 || args[1].value === r))
  ) return false;
  const test = insts.slice().reverse().find((i) => i.mnemonic === "cmp"),
    jump = insts.at(-1);
  if (!test || insts.indexOf(test) <= insts.indexOf(update)) return false;
  // Only a non-flag-setting AArch64 addition may separate CMP and B.NE.
  if (
    insts.slice(insts.indexOf(test) + 1, -1).some((i) =>
      i.mnemonic !== "add" || jump?.mnemonic !== "bne"
    )
  ) return false;
  return !operands(test)[1]?.shift &&
    operands(test)[0]?.value === r && operands(test)[1]?.value === end &&
    jump?.jump === b.addr && jump.condCode === "ne";
}

// Only straight-line chains of blocks and counted self-loops are admitted.
// AArch64 pre-indexed stores allocate the whole frame. On x86-64 require
// a full aligned traversal of a frame-pointer-relative red-zone array.
export function packedFrame(
  ir: IRFunction,
  arm: boolean,
): PackedFrame | undefined {
  const accesses: PackedFrame["accesses"] = new Map();
  const prior: IRInstruction[] = [];
  const seen = new Set<IRBasicBlock>();
  let b = ir.basicBlocks.get(ir.addr), length = 0, alias = "", closed = false;
  while (b) {
    if (seen.has(b)) return;
    seen.add(b);
    for (const [pos, i] of b.instructions.entries()) {
      const m = i.mnemonic, ops = operands(i), [d, s, t] = ops;
      const mem = ops.find((o) => o.type === "mem");
      if (!length) {
        if (
          arm && m === "stp" && t?.base === "sp" && t.disp === -32 &&
          !t.index && i.disasm?.endsWith("!") &&
          /^q\d+$/.test(String(d.value)) && /^q\d+$/.test(String(s.value)) &&
          !b.successors.has(b)
        ) {
          length = 8;
          accesses.set(i, "open");
        } else if (
          !arm && m === "movaps" && d?.base === "rbp" &&
          typeof d.index === "string" && d.scale === 4 && d.disp &&
          d.disp < 0 && d.disp >= -128 && d.disp % 16 === 0 && d.size === 16
        ) {
          length = -d.disp / 4;
          if (
            !prior.some((i) =>
              i.mnemonic === "mov" && operands(i)[0]?.value === "rbp" &&
              operands(i)[1]?.value === "rsp"
            ) ||
            !traversal(b, i, d.index, 4, length, prior)
          ) return;
          accesses.set(i, "fill");
        }
        continue;
      }
      if (closed) {
        if (m !== "ret" && m !== "nop") return;
        continue;
      }
      if (
        arm && m === "add" && d?.value === "sp" && s?.value === "sp" &&
        t?.value === length * 4 && !t.shift
      ) {
        accesses.set(i, "close");
        closed = true;
        continue;
      }
      if (
        arm && m === "mov" && s?.value === "sp" &&
        /^x\d+$/.test(String(d.value))
      ) {
        alias = String(d.value);
        accesses.set(i, "alias");
        continue;
      }
      if (
        alias &&
        ops.some((o, j) =>
          o.type === "reg" && canonical(o.value) === alias &&
          (j !== 0 && m !== "ldp" || !writes(i, alias))
        )
      ) return;
      if (
        arm && m === "ldp" && t?.base === "sp" && !t.index &&
        ops.length === 3 && !i.disasm?.includes("!") &&
        /^w\d+$/.test(String(d.value)) && /^w\d+$/.test(String(s.value))
      ) {
        const off = t.disp ?? 0;
        if (off < 0 || off % 4 || off + 8 > length * 4) return;
        accesses.set(i, "pair");
      } else if (mem && m !== "lea" && m !== "nop") {
        if (
          typeof mem.index !== "string" || mem.segment || mem.writeback ||
          i.disasm?.includes("!")
        ) return;
        const index = canonical(mem.index);
        if (index === alias) return;
        if (arm) {
          if (
            !alias || mem.base !== alias || mem.disp || ops.length !== 2 ||
            !/^w\d+$/.test(String(d.value))
          ) return;
        } else if (
          mem.base !== "rbp" || mem.scale !== 4 || mem.disp !== -length * 4 ||
          mem.size !== 4
        ) return;
        if (arm ? m === "str" : m === "mov" && d === mem) {
          const mask = b.instructions.slice(0, pos).reverse().find(
            (j) => writes(j, index),
          );
          if (
            !mask || mask.mnemonic !== "and" ||
            operands(mask).at(-1)?.value !== length - 1 ||
            operands(mask).at(-1)?.shift
          ) return;
          if (arm && (mem.shift?.type !== "lsl" || mem.shift.value !== 2)) {
            return;
          }
          accesses.set(i, "store");
        } else if (arm ? m === "ldr" && !mem.shift : m === "add" && s === mem) {
          if (
            !traversal(b, i, index, arm ? 4 : 1, length * (arm ? 4 : 1), prior)
          ) return;
          accesses.set(i, "load");
        } else return;
      }
      if (alias && writes(i, alias)) {
        if (b.successors.has(b)) return;
        alias = "";
      }
    }
    prior.push(...b.instructions);
    const next: IRBasicBlock[] = [...b.successors].filter((n) => n !== b);
    if (next.length > 1) return;
    b = next[0];
  }
  if (length && (!arm || closed) && seen.size === ir.basicBlocks.size) {
    return { length, accesses };
  }
}
