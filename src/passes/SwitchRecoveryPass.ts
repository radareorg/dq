import { arm64JumpTable } from "./Arm64JumpTable.ts";
import {
  BasicBlockInfo,
  CFGProvenance,
  type CheckedSwitchIndex,
  FunctionCFG,
  type InstructionInfo,
  type RawSwitchInfo,
  SwitchCaseInfo,
} from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";
import {
  extractMnemonic,
  isBreakpointMnemonic,
  isTerminatorMnemonic,
} from "../arch/Instructions.ts";

export interface SwitchRecoverySource {
  getOpsAt?(addr: number, count: number): InstructionInfo[];
  getByteOrder?(): "little" | "big" | undefined;
  readHex?(addr: number, size: number): string;
}

interface DetectedSwitch {
  branch: Pick<InstructionInfo, "addr" | "size">;
  minVal: number;
  maxVal: number;
  defaultAddr?: number;
  cases: SwitchCaseInfo[];
  provenance: CFGProvenance;
  tableAddr?: number;
  tableElemSize?: number;
  tableBase?: number;
  tableCount?: number;
  checkedIndex?: CheckedSwitchIndex;
  incomplete?: boolean;
}

function matchesTable(reported: DetectedSwitch, table: DetectedSwitch) {
  const keys = [
    "tableCount",
    "tableAddr",
    "tableElemSize",
    "tableBase",
    "defaultAddr",
  ] as const;
  if (
    keys.some((key) =>
      reported[key] !== undefined && reported[key] !== table[key]
    ) ||
    reported.cases.length !== table.cases.length ||
    new Set(reported.cases.map((c) => c.value)).size !== table.cases.length
  ) return false;
  return reported.cases.every((c) => table.cases[c.value]?.jump === c.jump);
}

export class SwitchRecoveryPass {
  private log = new Logger("switch");
  constructor(private source?: SwitchRecoverySource) {}

  recover(cfg: FunctionCFG): FunctionCFG {
    const blocks = cfg.blocks.map((block) => this.cloneBlock(block));
    const existing = new Set(blocks.map((block) => block.addr));

    for (const block of blocks) {
      const rawSwitch = block.rawSwitchOp || block.switchOp;
      if (rawSwitch?.cases?.length) {
        const detected = this.fromR2Switch(block, rawSwitch);
        if (detected.cases.length) {
          // A truncated table can still carry its full bound. Count labels,
          // including aliases, before trusting a reported dispatch.
          detected.incomplete =
            detected.cases.length !== rawSwitch.cases.length ||
            detected.tableCount !== undefined &&
              detected.tableCount !== detected.cases.length;
          if (
            extractMnemonic(block.ops.at(-1)) === "br" &&
            block.ops.some((op) =>
              ["ldrb", "ldrh", "ldrsw", "ldr"].includes(extractMnemonic(op))
            )
          ) {
            const table = arm64JumpTable(block, blocks, this.source);
            // Keep the reported targets available to the fallback. Only
            // replace the computed branch once the bytes and CFG agree.
            if (
              table && !detected.incomplete &&
              matchesTable(detected, table)
            ) {
              Object.assign(detected, table, { provenance: "r2-switch-op" });
            } else detected.incomplete = true;
          }
          this.applySwitch(block, blocks, existing, detected);
        }
        continue;
      }

      const detected = arm64JumpTable(block, blocks, this.source);
      if (detected) {
        // r2's jump-table analysis (anal.jmptbl) should have filled
        // switchop; reaching this scraper means it did not.
        this.log.warn(
          `switchop missing at 0x${block.addr.toString(16)}; ` +
            `recovered ${detected.cases.length} cases by disasm scraping (${detected.provenance})`,
        );
        this.applySwitch(block, blocks, existing, detected);
      }
    }

    return {
      blocks: blocks.sort((a, b) => a.addr - b.addr),
      exceptionHandlers: cfg.exceptionHandlers,
    };
  }

  private applySwitch(
    block: BasicBlockInfo,
    blocks: BasicBlockInfo[],
    existing: Set<number>,
    detected: DetectedSwitch,
  ): void {
    const brEnd = detected.branch?.addr
      ? detected.branch.addr + (detected.branch.size || 4)
      : undefined;
    if (brEnd !== undefined) {
      block.ops = block.ops.filter((op) => op.addr < brEnd);
      block.size = brEnd - block.addr;
    }
    block.jump = undefined;
    block.fail = undefined;
    const targets = detected.cases.map((c) => c.jump);
    if (detected.defaultAddr !== undefined) {
      targets.push(detected.defaultAddr);
    }
    block.succs = Array.from(new Set(targets));
    block.switchOp = {
      addr: detected.branch?.addr ?? block.addr,
      minVal: detected.minVal,
      maxVal: detected.maxVal,
      defaultAddr: detected.defaultAddr,
      cases: detected.cases,
      confidence: detected.incomplete ? "low" : "high",
      provenance: [detected.provenance],
      tableAddr: detected.tableAddr,
      tableElemSize: detected.tableElemSize,
      tableBase: detected.tableBase,
      tableCount: detected.tableCount,
      checkedIndex: detected.checkedIndex,
    };
    block.provenance = this.mergeProvenance(block.provenance, [
      detected.provenance,
    ]);
    block.edgeProvenance = block.succs.map((target) => ({
      target,
      confidence: detected.incomplete ? "low" : "high",
      provenance: [detected.provenance],
    }));

    const boundaries = new Set([...existing, ...block.succs]);
    for (const target of block.succs) {
      this.materializeBlockAt(
        target,
        blocks,
        existing,
        boundaries,
        detected.provenance,
      );
    }
  }

  private fromR2Switch(
    block: BasicBlockInfo,
    sw: RawSwitchInfo,
  ): DetectedSwitch {
    const defaultAddr = sw.def_val ?? sw.defval ?? sw.defaultAddr;
    const tableFact = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
    return {
      branch: this.findBranchOp(block) || { addr: sw.addr ?? block.addr },
      minVal: sw.min_val ?? sw.minval ?? sw.minVal ?? 0,
      maxVal: sw.max_val ?? sw.maxval ?? sw.maxVal ?? 0,
      // Jump-table facts emitted by patched r2 (daddr/dsize/baddr/amount);
      // absent on older releases, so every field stays optional.
      tableAddr: tableFact(sw.daddr ?? sw.tableAddr),
      tableElemSize: tableFact(sw.dsize ?? sw.tableElemSize),
      tableBase: tableFact(sw.baddr ?? sw.tableBase),
      tableCount: tableFact(sw.amount ?? sw.tableCount),
      defaultAddr: typeof defaultAddr === "number" &&
          Number.isSafeInteger(defaultAddr) && defaultAddr >= 0
        ? defaultAddr
        : undefined,
      cases: Array.isArray(sw.cases)
        ? sw.cases
          .flatMap(({ addr, value, jump }) =>
            typeof value === "number" && typeof jump === "number"
              ? [{ addr: typeof addr === "number" ? addr : jump, value, jump }]
              : []
          )
        : [],
      provenance: "r2-switch-op",
    };
  }

  private materializeBlockAt(
    target: number,
    blocks: BasicBlockInfo[],
    existing: Set<number>,
    boundaries: ReadonlySet<number>,
    provenance: CFGProvenance,
  ): void {
    if (existing.has(target)) return;
    // CFG normalization will split a block at an interior case entry.
    if (
      blocks.some((b) => b.addr < target && b.addr + (b.size ?? 0) > target)
    ) return;
    const rawOps = this.source?.getOpsAt?.(target, 16) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;
    const ops: InstructionInfo[] = [];
    let end = target, terminal = false;
    for (const op of rawOps) {
      if (op.addr !== end || !op.size || op.size < 1) return;
      ops.push(op);
      end += op.size;
      const mnemonic = extractMnemonic(op);
      terminal = isTerminatorMnemonic(mnemonic) ||
        isBreakpointMnemonic(mnemonic) ||
        /^(?:ret|[ucr]?jmp|trap)$/.test(op.type ?? "");
      if (terminal || boundaries.has(end)) break;
    }
    // A fixed-size read ending in the middle of an arm proves no exit.
    if (!terminal && !boundaries.has(end)) return;
    const last = ops.at(-1)!;
    blocks.push({
      addr: target,
      size: end - target,
      jump: terminal ? last.jump : end,
      fail: terminal ? last.fail : undefined,
      ops,
      succs: [],
      provenance: [provenance],
    });
    existing.add(target);
  }

  private findBranchOp(block: BasicBlockInfo): InstructionInfo | undefined {
    return [...(block.ops || [])].reverse().find((op) =>
      extractMnemonic(op) === "br"
    );
  }

  private cloneBlock(block: BasicBlockInfo): BasicBlockInfo {
    return {
      ...block,
      ops: [...(block.ops || [])],
      succs: [...(block.succs || [])],
      switchOp: block.switchOp
        ? {
          ...block.switchOp,
          cases: [...block.switchOp.cases],
          provenance: [...(block.switchOp.provenance || [])],
        }
        : undefined,
      provenance: [...(block.provenance || [])],
      edgeProvenance: (block.edgeProvenance || []).map((edge) => ({
        ...edge,
        provenance: [...edge.provenance],
      })),
    };
  }

  private mergeProvenance(
    current: CFGProvenance[] | undefined,
    added: CFGProvenance[],
  ): CFGProvenance[] {
    return Array.from(new Set([...(current || []), ...added]));
  }
}
