import { isReadRange } from "../r2/AddressRange.ts";
import {
  BasicBlockInfo,
  CFGConfidence,
  CFGEdgeInfo,
  FunctionCFG,
  FunctionInfo,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import {
  extractMnemonic,
  isBranchMnemonic,
  isBreakpointMnemonic,
  isTerminatorMnemonic,
} from "../arch/Instructions.ts";

export interface CFGInstructionSource {
  getOpsAt?(addr: number, count: number): InstructionInfo[];
  getFunctionAt?(addr: number): Pick<FunctionInfo, "addr"> | undefined;
}

function hasPacketRange(op: InstructionInfo): boolean {
  return op.opex?.packet !== undefined && isReadRange(op.addr, op.size ?? 0);
}

function insidePacket(packet: InstructionInfo, addr: number): boolean {
  return addr > packet.addr && addr - packet.addr < (packet.size ?? 0);
}

export class CFGNormalizer {
  constructor(private source?: CFGInstructionSource) {}

  normalize(cfg: FunctionCFG): FunctionCFG {
    const blocks = cfg.blocks.map((block) => this.cloneBlock(block));
    // Either agfj or the decoded terminator may own the branch metadata.
    // Include both sources before splitting blocks or fetching missing targets.
    for (const block of blocks) {
      if (!this.endsInBranch(block)) continue;
      const last = block.ops.at(-1);
      block.jump ??= last?.jump;
      block.fail ??= last?.fail;
    }
    this.splitBranchTargets(blocks);
    for (const block of blocks) {
      const trap = block.ops.findIndex((op) =>
        isBreakpointMnemonic(extractMnemonic(op))
      );
      if (trap < 0) continue;
      // Instructions after a trap are reachable only via a separate entry.
      const op = block.ops[trap];
      block.ops.length = trap + 1;
      block.size = op.addr + (op.size ?? 1) - block.addr;
      block.jump = block.fail = undefined;
      block.switchOp = block.rawSwitchOp = undefined;
      block.succs = [];
      block.edgeProvenance = [];
    }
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
    // An unmodeled packet still owns its full encoding. Only query
    // intervals for missing targets, without indexing every encoded byte.
    const packets = blocks.flatMap((block) => block.ops.filter(hasPacketRange));

    for (const block of [...blocks]) {
      for (const target of [block.jump, block.fail]) {
        if (
          typeof target !== "number" ||
          existing.has(target) ||
          target < minAddr ||
          target > maxMaterializedAddr ||
          packets.some((op) => insidePacket(op, target))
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
    return lastType === "jmp" || lastType === "cjmp" || lastType === "ucjmp" ||
      isBranchMnemonic(extractMnemonic(lastOp));
  }

  private isInvalidOp(op: InstructionInfo | undefined): boolean {
    const type = String(op?.type || "").toLowerCase();
    return (type === "ill" || type === "invalid") &&
      !isBreakpointMnemonic(extractMnemonic(op));
  }

  private isTerminalOp(op: InstructionInfo | undefined): boolean {
    const type = String(op?.type || "").toLowerCase();
    return type === "ret" || type === "jmp" || type === "cjmp" ||
      isBreakpointMnemonic(extractMnemonic(op)) ||
      isTerminatorMnemonic(extractMnemonic(op));
  }

  private cloneBlock(block: BasicBlockInfo): BasicBlockInfo {
    // agfj can repeat a trailing word from a different entry in this
    // block. On this path the preceding packet already consumed it.
    const ops: InstructionInfo[] = [];
    let packet: InstructionInfo | undefined;
    for (const op of block.ops || []) {
      if (packet && insidePacket(packet, op.addr)) continue;
      ops.push(op);
      packet = hasPacketRange(op) ? op : undefined;
    }
    return {
      ...block,
      ops,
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
