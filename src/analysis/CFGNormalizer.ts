import {
  BasicBlockInfo,
  CFGConfidence,
  CFGEdgeInfo,
  CFGProvenance,
  FunctionCFG,
} from "../r2/RadareInterface.ts";

export interface CFGInstructionSource {
  getOpsAt?(addr: number, count: number): any[];
}

export class CFGNormalizer {
  constructor(private source?: CFGInstructionSource) {}

  normalize(cfg: FunctionCFG): FunctionCFG {
    const blocks = cfg.blocks.map((block) => this.cloneBlock(block));
    this.materializeMissingNearBranchTargets(blocks);
    this.repairBranchSuccessors(blocks);
    return { blocks: blocks.sort((a, b) => a.addr - b.addr) };
  }

  private materializeMissingNearBranchTargets(blocks: BasicBlockInfo[]): void {
    const existing = new Set(blocks.map((b) => b.addr));
    const minAddr = blocks.reduce(
      (min, b) => Math.min(min, b.addr || min),
      Number.POSITIVE_INFINITY,
    );
    const maxEnd = blocks.reduce(
      (max, b) => Math.max(max, (b.addr || 0) + (b.size || 0)),
      0,
    );
    const maxMaterializedAddr = maxEnd + 0x80;

    for (const block of [...blocks]) {
      for (const target of [block.jump, block.fail]) {
        if (
          typeof target !== "number" ||
          existing.has(target) ||
          target < minAddr ||
          target > maxMaterializedAddr
        ) {
          continue;
        }
        this.materializeLinearBlockAt(
          target,
          blocks,
          existing,
          maxMaterializedAddr,
        );
      }
    }
  }

  private repairBranchSuccessors(blocks: BasicBlockInfo[]): void {
    const blockAddrs = new Set(blocks.map((b) => b.addr));
    for (const block of blocks) {
      const succs = new Set(
        (Array.isArray(block.succs) ? block.succs : []).filter((addr) =>
          blockAddrs.has(addr)
        ),
      );
      const edgeFacts = new Map<number, CFGEdgeInfo>();
      for (const edge of block.edgeProvenance || []) {
        if (blockAddrs.has(edge.target)) {
          edgeFacts.set(edge.target, this.cloneEdge(edge));
        }
      }

      // radare2's agfj carries edges as block-level jump/fail rather than a
      // succs list: `jump` is also the continuation of fallthrough blocks
      // (e.g. a loop preheader), so record the edges for every block.
      const endsInBranch = this.endsInBranch(block);
      for (const target of [block.jump, block.fail]) {
        if (typeof target !== "number" || !blockAddrs.has(target)) {
          continue;
        }
        if (!succs.has(target)) {
          edgeFacts.set(target, {
            target,
            confidence: this.edgeConfidence(blocks, target),
            provenance: [endsInBranch ? "near-branch-repair" : "fallthrough"],
          });
        }
        succs.add(target);
      }

      block.succs = Array.from(succs);
      block.edgeProvenance = Array.from(edgeFacts.values());
    }
  }

  private edgeConfidence(
    blocks: BasicBlockInfo[],
    target: number,
  ): CFGConfidence {
    const targetBlock = blocks.find((block) => block.addr === target);
    return targetBlock?.provenance?.includes("linear-materialized")
      ? "medium"
      : "high";
  }

  private materializeLinearBlockAt(
    target: number,
    blocks: BasicBlockInfo[],
    existing: Set<number>,
    maxAddr: number,
  ): void {
    if (existing.has(target)) return;
    const rawOps = this.source?.getOpsAt?.(target, 32) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;

    const ops = [];
    for (const op of rawOps) {
      if (
        typeof op.addr === "number" && (op.addr < target || op.addr > maxAddr)
      ) {
        break;
      }
      if (this.isInvalidOp(op)) break;
      ops.push(op);
      if (this.isTerminalOp(op)) break;
    }
    if (ops.length === 0) return;

    const last = ops[ops.length - 1];
    const end = (last.addr || target) + (last.size || 1);
    blocks.push({
      addr: target,
      size: end - target,
      jump: typeof last.jump === "number" ? last.jump : undefined,
      fail: typeof last.fail === "number" ? last.fail : undefined,
      ops,
      succs: [],
      provenance: ["linear-materialized"],
    });
    existing.add(target);
  }

  private endsInBranch(block: BasicBlockInfo): boolean {
    const lastOp = block.ops?.[block.ops.length - 1];
    const lastType = String(lastOp?.type || "").toLowerCase();
    const mnemonic = this.mnemonic(lastOp);
    return lastType === "jmp" || lastType === "cjmp" ||
      /^(b|b\.[a-z]+|j[a-z]+)$/.test(mnemonic);
  }

  private isInvalidOp(op: any): boolean {
    const type = String(op?.type || "").toLowerCase();
    return type === "ill" || type === "invalid" ||
      this.mnemonic(op) === "int3";
  }

  private isTerminalOp(op: any): boolean {
    const type = String(op?.type || "").toLowerCase();
    const mnemonic = this.mnemonic(op);
    return type === "ret" || type === "jmp" || type === "cjmp" ||
      /^(ret|b|b\.[a-z]+|j[a-z]+)$/.test(mnemonic);
  }

  private mnemonic(op: any): string {
    return String(op?.mnemonic || op?.opcode || op?.disasm || "")
      .split(/\s+/)[0]
      .toLowerCase();
  }

  private cloneBlock(block: BasicBlockInfo): BasicBlockInfo {
    return {
      ...block,
      ops: [...(block.ops || [])],
      succs: [...(block.succs || [])],
      provenance: block.provenance?.length
        ? [...block.provenance]
        : ["r2-agfj"],
      edgeProvenance: (block.edgeProvenance || []).map((edge) =>
        this.cloneEdge(edge)
      ),
    };
  }

  private cloneEdge(edge: CFGEdgeInfo): CFGEdgeInfo {
    return {
      target: edge.target,
      confidence: edge.confidence,
      provenance: [...edge.provenance],
    };
  }
}
