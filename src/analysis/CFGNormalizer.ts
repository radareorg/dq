import {
  BasicBlockInfo,
  CFGConfidence,
  CFGEdgeInfo,
  CFGProvenance,
  FunctionCFG,
  FunctionInfo,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import {
  extractMnemonic,
  isBranchMnemonic,
  isBreakpointMnemonic,
  isConditionalBranchMnemonic,
  isTerminatorMnemonic,
} from "../arch/Instructions.ts";

export interface CFGInstructionSource {
  getOpsAt?(addr: number, count: number): InstructionInfo[];
  getFunctionAt?(addr: number): Pick<FunctionInfo, "addr"> | undefined;
}

export class CFGNormalizer {
  constructor(private source?: CFGInstructionSource) {}

  normalize(cfg: FunctionCFG): FunctionCFG {
    const blocks = cfg.blocks.map((block) => this.cloneBlock(block));
    this.splitBranchTargets(blocks);
    this.dropTrapGuards(blocks);
    this.materializeExceptionHandlers(blocks, cfg.exceptionHandlers || []);
    this.materializeMissingNearBranchTargets(
      blocks,
      cfg.attributes?.lineal === true,
    );
    this.repairBranchSuccessors(blocks);
    return {
      ...cfg,
      blocks: blocks.sort((a, b) => a.addr - b.addr),
      exceptionHandlers: cfg.exceptionHandlers,
    };
  }

  /** A jump may target a decoded instruction inside a reported block. */
  private splitBranchTargets(blocks: BasicBlockInfo[]): void {
    const starts = new Set(blocks.map((block) => block.addr));
    const targets = new Set<number>();
    for (const block of blocks) {
      for (const target of [block.jump, block.fail, ...block.succs ?? []]) {
        if (typeof target === "number" && !starts.has(target)) {
          targets.add(target);
        }
      }
    }
    if (!targets.size) return;

    for (const original of [...blocks]) {
      let block = original;
      for (let index = 1; index < block.ops.length; index++) {
        const target = block.ops[index].addr;
        if (!targets.has(target) || starts.has(target)) continue;
        const tail = {
          ...block,
          addr: target,
          size: block.size === undefined
            ? undefined
            : block.addr + block.size - target,
          ops: block.ops.slice(index),
        };
        block.size = target - block.addr;
        block.ops = block.ops.slice(0, index);
        block.jump = target;
        block.fail = undefined;
        block.succs = [target];
        block.switchOp = undefined;
        block.rawSwitchOp = undefined;
        block.edgeProvenance = [];
        blocks.push(tail);
        starts.add(target);
        block = tail;
        index = 0;
      }
    }
  }

  /**
   * `agfj` follows ordinary branches and therefore omits disconnected catch
   * entries. Materialize each entry linearly up to the next known block; do
   * not add an exception edge, because it would be mistaken for a normal
   * conditional edge by loop/diamond recovery.
   */
  private materializeExceptionHandlers(
    blocks: BasicBlockInfo[],
    handlers: FunctionCFG["exceptionHandlers"],
  ): void {
    if (!handlers?.length || blocks.length === 0) return;
    const existing = new Set(blocks.map((block) => block.addr));
    const functionEnd = blocks.reduce(
      (end, block) => Math.max(end, block.addr + (block.size || 0)),
      0,
    );
    const targets = Array.from(
      new Set(handlers.map((entry) => entry.handler)),
    ).sort((a, b) => a - b);

    for (const target of targets) {
      if (existing.has(target) || target >= functionEnd) continue;
      const boundary = [...blocks.map((block) => block.addr), ...targets]
        .filter((addr) => addr > target)
        .reduce((nearest, addr) => Math.min(nearest, addr), functionEnd);
      this.materializeExceptionHandlerAt(
        target,
        boundary,
        blocks,
        existing,
      );
    }
  }

  private materializeExceptionHandlerAt(
    target: number,
    boundary: number,
    blocks: BasicBlockInfo[],
    existing: Set<number>,
  ): void {
    const rawOps = this.source?.getOpsAt?.(target, 256) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;

    const ops = [];
    for (const op of rawOps) {
      const addr = op?.addr ?? op?.offset;
      if (typeof addr !== "number" || addr < target || addr >= boundary) break;
      if (this.isInvalidOp(op)) break;
      ops.push(op);
      if (this.isTerminalOp(op)) break;
    }
    if (ops.length === 0) return;

    const last = ops[ops.length - 1];
    const end = (last.addr ?? last.offset ?? target) + (last.size || 1);
    const terminal = this.isTerminalOp(last);
    blocks.push({
      addr: target,
      size: end - target,
      jump: typeof last.jump === "number"
        ? last.jump
        : !terminal && end === boundary
        ? boundary
        : undefined,
      fail: typeof last.fail === "number" ? last.fail : undefined,
      ops,
      succs: [],
      provenance: ["exception-handler"],
    });
    existing.add(target);
  }

  /**
   * Compiler-inserted trap guards (Swift/Rust overflow checks: adds/subs
   * followed by a b.vs/b.vc whose doomed edge lands on a brk-only block)
   * carry no source-level control flow and shred the structurer's output.
   * Remove the conditional branch, keep the surviving edge, and drop the
   * trap blocks nobody else references.
   */
  private dropTrapGuards(blocks: BasicBlockInfo[]): void {
    const trapAddrs = new Set(
      blocks
        .filter((b) =>
          (b.ops?.length || 0) > 0 &&
          b.ops.every((op) => isBreakpointMnemonic(extractMnemonic(op)))
        )
        .map((b) => b.addr),
    );
    if (trapAddrs.size === 0) return;

    for (const block of blocks) {
      const last = block.ops?.[block.ops.length - 1];
      if (!last) continue;
      const lastType = String(last.type || "").toLowerCase();
      const conditional = lastType === "cjmp" ||
        isConditionalBranchMnemonic(extractMnemonic(last));
      if (!conditional) continue;
      const jumpTrap = typeof block.jump === "number" &&
        trapAddrs.has(block.jump);
      const failTrap = typeof block.fail === "number" &&
        trapAddrs.has(block.fail);
      if (jumpTrap === failTrap) continue;
      const survivor = jumpTrap ? block.fail : block.jump;
      block.ops = block.ops.slice(0, -1);
      block.jump = typeof survivor === "number" ? survivor : undefined;
      block.fail = undefined;
      block.succs = typeof survivor === "number" ? [survivor] : [];
      block.provenance = [...(block.provenance || []), "trap-guard-elided"];
    }

    // Trap blocks that lost all their guards are dead weight.
    const referenced = new Set<number>();
    for (const block of blocks) {
      if (typeof block.jump === "number") referenced.add(block.jump);
      if (typeof block.fail === "number") referenced.add(block.fail);
      for (const s of block.succs || []) referenced.add(s);
    }
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (trapAddrs.has(blocks[i].addr) && !referenced.has(blocks[i].addr)) {
        blocks.splice(i, 1);
      }
    }
  }

  private materializeMissingNearBranchTargets(
    blocks: BasicBlockInfo[],
    lineal = false,
  ): void {
    const existing = new Set(blocks.map((b) => b.addr));
    const minAddr = blocks.reduce(
      (min, b) => Math.min(min, b.addr || min),
      Number.POSITIVE_INFINITY,
    );
    const maxEnd = blocks.reduce(
      (max, b) => Math.max(max, (b.addr || 0) + (b.size || 0)),
      0,
    );
    // E proves the allocated extent is already covered, not that execution
    // is straight-line. External branches cannot extend that extent.
    const maxMaterializedAddr = lineal ? maxEnd - 1 : maxEnd + 0x80;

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
        // A tail transfer into an independently analyzed function must not
        // turn that function's body into nearby blocks of this one.
        const owner = this.source?.getFunctionAt?.(target);
        if (owner && !existing.has(owner.addr)) continue;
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
      // agfj can omit the block-level edge for a jump to the function entry
      // (tail-call classification). An instruction target inside this CFG
      // is still a real edge, including a stack-split retry or ordinary loop.
      const last = block.ops.at(-1);
      if (
        endsInBranch && block.jump === undefined &&
        typeof last?.jump === "number" && blockAddrs.has(last.jump)
      ) block.jump = last.jump;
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
    return lastType === "jmp" || lastType === "cjmp" ||
      isBranchMnemonic(extractMnemonic(lastOp));
  }

  private isInvalidOp(op: InstructionInfo | undefined): boolean {
    const type = String(op?.type || "").toLowerCase();
    return type === "ill" || type === "invalid" ||
      isBreakpointMnemonic(extractMnemonic(op));
  }

  private isTerminalOp(op: InstructionInfo | undefined): boolean {
    const type = String(op?.type || "").toLowerCase();
    return type === "ret" || type === "jmp" || type === "cjmp" ||
      isTerminatorMnemonic(extractMnemonic(op));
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
