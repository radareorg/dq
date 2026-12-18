import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  IROpcode,
  IRRegister,
} from "../ir/IR.ts";

export interface SwiftDecisionTree {
  root: IRBasicBlock;
  register: string;
  tests: Set<IRBasicBlock>;
  cases: Map<number, number[]>;
  fallback: number;
}

// Only flag comparisons and direct transfers are transparent. In
// particular, do not move a test past a call, store or selector update.
function comparison(block: IRBasicBlock) {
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
  const first = block.instructions[0];
  const [reg, limit] = first.operands;
  if (!(reg instanceof IRRegister) || !/^x\d+$/.test(reg.name)) return;
  let key = 0;
  if (code === "cbz" || code === "cbnz") {
    if (first !== branch) return;
    code = code === "cbz" ? "beq" : "bne";
  } else {
    if (
      block.instructions.length !== 2 || first.mnemonic !== "cmp" ||
      first.operands.length !== 2 || !(limit instanceof IRConstant) ||
      !/^b(eq|ne|lt|le|gt|ge)$/.test(code)
    ) return;
    key = Number(limit.value);
    if (!Number.isSafeInteger(key)) return;
  }
  const yes = [...block.successors].find((b) => b.addr === branch.jump);
  const no = [...block.successors].find((b) => b.addr === branch.fail);
  if (!yes || !no || yes === no) return;
  return { register: reg.name, code, key, yes, no };
}

// Partition the full signed Int domain along each edge. Every interval
// other than isolated keys must reach one common miss path.
export function swiftDecisionTrees(
  blocks: IRBasicBlock[],
): SwiftDecisionTree[] {
  if (blocks.length > 64) return [];
  const comparisons = new Map(blocks.map((b) => [b, comparison(b)]));
  const result: SwiftDecisionTree[] = [];
  for (const root of blocks) {
    const start = comparisons.get(root);
    if (!start) continue;
    const tests = new Set<IRBasicBlock>();
    const hits = new Map<number, number>();
    let fallback: number | undefined;
    let budget = blocks.length * 4;
    function trace(block: IRBasicBlock, lo: bigint, hi: bigint): boolean {
      if (lo > hi) return true;
      if (--budget < 0) return false;
      const test = comparisons.get(block);
      if (test && test.register === start!.register) {
        tests.add(block);
        const { code, yes, no } = test;
        const key = BigInt(test.key);
        if (code === "beq" || code === "bne") {
          const hit = code === "beq" ? yes : no;
          const miss = code === "beq" ? no : yes;
          if (key < lo || key > hi) return trace(miss, lo, hi);
          return trace(hit, key, key) && trace(miss, lo, key - 1n) &&
            trace(miss, key + 1n, hi);
        }
        const cut = code === "ble" || code === "bgt" ? key + 1n : key;
        const less = code === "ble" || code === "blt";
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
      if (lo === hi && Number.isSafeInteger(Number(lo))) {
        hits.set(Number(lo), block.addr);
      } else if (fallback === undefined) fallback = block.addr;
      else if (block.addr !== fallback) return false;
      return true;
    }
    if (
      !trace(root, -(1n << 63n), (1n << 63n) - 1n) || fallback === undefined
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
    if (count >= 3) {
      result.push({ root, register: start.register, tests, cases, fallback });
    }
  }
  return result;
}
