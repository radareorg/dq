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

const exceptionCfg: FunctionCFG = {
  blocks: [{
    addr: 0x200,
    size: 0x10,
    jump: 0x21a,
    ops: [{ addr: 0x200, size: 0x10, type: "jmp", jump: 0x21a }],
    succs: [],
  }, {
    addr: 0x21a,
    size: 4,
    ops: [{ addr: 0x21a, size: 4, type: "ret", mnemonic: "ret" }],
    succs: [],
  }],
  exceptionHandlers: [{
    index: 0,
    source: 0x200,
    from: 0x204,
    to: 0x20c,
    handler: 0x210,
    filter: 0,
  }],
};

const withException = new CFGNormalizer({
  getOpsAt: (addr: number) =>
    addr === 0x210
      ? [{ addr: 0x210, size: 2, mnemonic: "catch", type: "load" }, {
        addr: 0x212,
        size: 4,
        mnemonic: "call2",
        type: "call",
      }, {
        addr: 0x216,
        size: 4,
        mnemonic: "mov",
        type: "mov",
      }, {
        addr: 0x21a,
        size: 4,
        mnemonic: "ret",
        type: "ret",
      }]
      : [],
}).normalize(exceptionCfg);
const handlerBlock = withException.blocks.find((block) =>
  block.addr === 0x210
)!;
assert("normalizer materializes exception handler entry", !!handlerBlock);
assert(
  "exception handler has explicit provenance",
  handlerBlock.provenance?.includes("exception-handler") === true,
);
assert(
  "fallthrough handler stops at and links to the next normal block",
  handlerBlock.ops.length === 3 && handlerBlock.succs.includes(0x21a),
);
assert(
  "exception handler is not an ordinary successor of the protected block",
  !withException.blocks.find((block) => block.addr === 0x200)!.succs.includes(
    0x210,
  ),
);
