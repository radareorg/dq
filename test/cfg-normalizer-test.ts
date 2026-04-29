// test/cfg-normalizer-test.ts
// Focused tests for CFG normalization provenance.

import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import { FunctionCFG } from "../src/r2/RadareInterface.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const cfg: FunctionCFG = {
  blocks: [{
    addr: 0x100,
    size: 4,
    jump: 0x110,
    ops: [{
      addr: 0x100,
      size: 4,
      type: "jmp",
      mnemonic: "b",
      jump: 0x110,
    }],
    succs: [],
    provenance: ["r2-agfj"],
  }],
};

const normalized = new CFGNormalizer({
  getOpsAt: (addr: number) =>
    addr === 0x110
      ? [{
        addr: 0x110,
        size: 4,
        type: "ret",
        mnemonic: "ret",
      }]
      : [],
}).normalize(cfg);

const sourceBlock = normalized.blocks.find((block) => block.addr === 0x100)!;
const targetBlock = normalized.blocks.find((block) => block.addr === 0x110)!;

assert(
  "normalizer materializes missing near branch target",
  !!targetBlock,
);
assert(
  "materialized block records provenance",
  targetBlock.provenance?.includes("linear-materialized") === true,
);
assert(
  "normalizer repairs branch successor",
  sourceBlock.succs.includes(0x110),
);
assert(
  "repaired edge records provenance",
  sourceBlock.edgeProvenance?.some((edge) =>
    edge.target === 0x110 &&
    edge.provenance.includes("near-branch-repair") &&
    edge.confidence === "medium"
  ) === true,
);
