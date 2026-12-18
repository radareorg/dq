import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  IROpcode,
  IRRegister,
} from "../ir/IR.ts";
import { predecessorCompare } from "./ConditionRecovery.ts";

export interface SwiftDecisionTree {
  root: IRBasicBlock;
  register: string;
  tests: Set<IRBasicBlock>;
  cases: Map<number, number[]>;
  fallback: number;
}

// Only flag comparisons and direct transfers are transparent. In
// particular, do not move a test past a call, store or selector update.
function comparison(block: IRBasicBlock, entry: number) {
  const branch = block.instructions.at(-1);
  if (
    !branch || branch.opcode !== IROpcode.CJmp ||
    branch.jump === undefined || branch.fail === undefined ||
    block.successors.size !== 2 || block.switchOp ||
    block.instructions.some((i) =>
      i.unlifted?.length || i.sourceStatement ||
      i.sourceCondition || instructionHasStateBarrier(i)
    )
  ) return;
  let code = branch.mnemonic ?? "";
  const direct = code === "cbz" || code === "cbnz";
  const first = block.instructions.length === 1 && !direct
    ? predecessorCompare(block, branch, entry)
    : block.instructions[0];
  if (!first) return;
  const [reg, limit] = first.operands;
  if (!(reg instanceof IRRegister) || !/^[wx]\d+$/.test(reg.name)) return;
  let key = 0;
  if (direct) {
    if (first !== branch) return;
    code = code === "cbz" ? "beq" : "bne";
  } else {
    if (
      block.instructions.length > 2 || first.mnemonic !== "cmp" ||
      first.operands.length !== 2 || !(limit instanceof IRConstant) ||
      !/^b(eq|ne|lt|le|gt|ge|lo|hs|hi|ls|cc|cs)$/.test(code)
    ) return;
    key = Number(limit.value);
    if (!Number.isSafeInteger(key)) return;
  }
  const yes = [...block.successors].find((b) => b.addr === branch.jump);
  const no = [...block.successors].find((b) => b.addr === branch.fail);
  if (!yes || !no || yes === no) return;
  return { register: reg.name, code, key, yes, no };
}

// Track disjoint intervals of the actual register width. Only enumerate
// short runs of adjacent labels. Wide intervals must agree on one default.
export function swiftDecisionTrees(
  blocks: IRBasicBlock[],
  entry: number,
): SwiftDecisionTree[] {
  const comparisons = new Map(blocks.map((b) => [b, comparison(b, entry)]));
  const result: SwiftDecisionTree[] = [];
  for (const root of blocks) {
    const start = comparisons.get(root);
    if (!start) continue;
    const bits = start.register.startsWith("w") ? 32 : 64;
    const span = 1n << BigInt(bits);
    const half = span >> 1n;
    const tests = new Set<IRBasicBlock>();
    const hits = new Map<number, number>();
    let fallback: number | undefined;
    let budget = Math.min(512, blocks.length * 8);
    function trace(block: IRBasicBlock, lo: bigint, hi: bigint): boolean {
      if (lo > hi) return true;
      if (--budget < 0) return false;
      const test = comparisons.get(block);
      if (test && test.register === start!.register) {
        tests.add(block);
        const { code, yes, no } = test;
        const key = BigInt(test.key);
        if (key < -half || key >= span) return false;
        if (code === "beq" || code === "bne") {
          const hit = code === "beq" ? yes : no;
          const miss = code === "beq" ? no : yes;
          const value = BigInt.asIntN(bits, key);
          if (value < lo || value > hi) return trace(miss, lo, hi);
          return trace(hit, value, value) && trace(miss, lo, value - 1n) &&
            trace(miss, value + 1n, hi);
        }
        // Unsigned order wraps at zero in our signed coordinates. Split
        // there before translating the cut, including after signed tests.
        const unsigned = /^(?:bhi|bls|blo|bhs|bcc|bcs)$/.test(code);
        if (unsigned && lo < 0n && hi >= 0n) {
          return trace(block, lo, -1n) && trace(block, 0n, hi);
        }
        const limit = unsigned
          ? BigInt.asUintN(bits, key) - (hi < 0n ? span : 0n)
          : BigInt.asIntN(bits, key);
        const cut = /^(?:ble|bgt|bls|bhi)$/.test(code) ? limit + 1n : limit;
        const less = /^(?:ble|blt|bls|blo|bcc)$/.test(code);
        return trace(less ? yes : no, lo, cut <= hi ? cut - 1n : hi) &&
          trace(less ? no : yes, cut >= lo ? cut : lo, hi);
      }
      const [jump] = block.instructions;
      if (
        block.instructions.length === 1 && jump.mnemonic === "b" &&
        jump.opcode === IROpcode.Jmp && !block.switchOp &&
        block.successors.size === 1 &&
        !jump.sourceStatement && !jump.unlifted?.length &&
        !instructionHasStateBarrier(jump)
      ) {
        const [next] = block.successors;
        if (jump.jump === next.addr) {
          tests.add(block);
          return trace(next, lo, hi);
        }
      }
      if (hi - lo < 16n) {
        for (let key = lo; key <= hi; key++) {
          if (!Number.isSafeInteger(Number(key))) return false;
          hits.set(Number(key), block.addr);
        }
      } else if (fallback === undefined) fallback = block.addr;
      else if (block.addr !== fallback) return false;
      return true;
    }
    if (
      !trace(root, -half, half - 1n) || fallback === undefined ||
      tests.size < 3
    ) continue;
    const cases = new Map<number, number[]>();
    let count = 0;
    for (const [key, target] of [...hits].sort(([a], [b]) => a - b)) {
      if (target === fallback) continue;
      const labels = cases.get(target) ?? [];
      labels.push(key);
      cases.set(target, labels);
      count++;
    }
    if (count >= 3 && count <= 128) {
      result.push({ root, register: start.register, tests, cases, fallback });
    }
  }
  return result;
}
