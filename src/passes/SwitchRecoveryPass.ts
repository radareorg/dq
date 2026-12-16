import {
  BasicBlockInfo,
  CFGProvenance,
  type DecodedOperand,
  FunctionCFG,
  type InstructionInfo,
  type RawSwitchInfo,
  SwitchCaseInfo,
} from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";
import { extractMnemonic } from "../arch/Instructions.ts";

export interface SwitchRecoverySource {
  getOpsAt?(addr: number, count: number): InstructionInfo[];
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
          this.applySwitch(block, blocks, existing, detected);
        }
        continue;
      }

      const detected = this.detectArm64SignedOffsetJumpTable(block, blocks) ||
        this.detectArm64ByteJumpTable(block, blocks);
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
      confidence: "high",
      provenance: [detected.provenance],
      tableAddr: detected.tableAddr,
      tableElemSize: detected.tableElemSize,
      tableBase: detected.tableBase,
      tableCount: detected.tableCount,
    };
    block.provenance = this.mergeProvenance(block.provenance, [
      detected.provenance,
    ]);
    block.edgeProvenance = block.succs.map((target) => ({
      target,
      confidence: "high",
      provenance: [detected.provenance],
    }));

    for (const target of block.succs) {
      this.materializeBlockAt(
        target,
        blocks,
        existing,
        detected.cases,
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
    cases: SwitchCaseInfo[],
    provenance: CFGProvenance,
  ): void {
    if (existing.has(target)) return;
    const allTargets = Array.from(new Set(cases.map((c) => c.jump))).sort((
      a,
      b,
    ) => a - b);
    const nextTarget = allTargets.find((addr) => addr > target);
    const rawOps = this.source?.getOpsAt?.(target, 16) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;
    const ops = rawOps.filter((op) =>
      typeof op.addr !== "number" || nextTarget === undefined ||
      op.addr < nextTarget
    );
    if (ops.length === 0) return;

    const last = ops[ops.length - 1];
    const end = (last.addr || target) + (last.size || 4);
    blocks.push({
      addr: target,
      size: end - target,
      jump: typeof last.jump === "number" ? last.jump : undefined,
      fail: typeof last.fail === "number" ? last.fail : undefined,
      ops,
      succs: [],
      provenance: [provenance],
    });
    existing.add(target);
  }

  private detectArm64ByteJumpTable(
    block: BasicBlockInfo,
    blocks: BasicBlockInfo[],
  ): DetectedSwitch | undefined {
    const ops = block.ops || [];
    const branch = this.findBranchOp(block);
    if (!branch) return undefined;
    const branchReg = this.branchRegister(branch);
    if (typeof branchReg !== "string") return undefined;

    const bounds = this.switchBounds(block, blocks);
    if (!bounds) return undefined;
    const { defaultAddr, maxVal } = bounds;

    const baseOp = ops.find((op) =>
      extractMnemonic(op) === "adr" &&
      this.writesRegister(op, branchReg) &&
      typeof op.ptr === "number"
    );
    const tableOp = ops.find((op) =>
      extractMnemonic(op) === "ldrb" && Array.isArray(op.refs)
    );
    const tableRef = tableOp?.refs?.find((ref) =>
      typeof ref.addr === "number" &&
      String(ref.type || "").toUpperCase() === "DATA"
    );
    const scaledAdd = ops.find((op) =>
      extractMnemonic(op) === "add" &&
      this.writesRegister(op, branchReg) &&
      this.shiftAmount(op) !== undefined
    );
    const shift = scaledAdd ? this.shiftAmount(scaledAdd) ?? 0 : 0;
    if (
      baseOp?.ptr === undefined || tableRef?.addr === undefined || shift < 1 ||
      shift > 4
    ) return undefined;

    const count = maxVal + 1;
    const tableHex = this.source?.readHex?.(tableRef.addr, count)?.trim() || "";
    if (!/^[0-9a-fA-F]+$/.test(tableHex) || tableHex.length < count * 2) {
      return undefined;
    }

    const scale = 1 << shift;
    const cases = [];
    for (let value = 0; value < count; value++) {
      const index = parseInt(tableHex.slice(value * 2, value * 2 + 2), 16);
      cases.push({
        addr: branch.addr,
        value,
        jump: baseOp.ptr + index * scale,
      });
    }
    return {
      branch,
      minVal: 0,
      maxVal,
      defaultAddr: typeof defaultAddr === "number" ? defaultAddr : undefined,
      cases,
      provenance: "arm64-jump-table",
      tableAddr: tableRef.addr,
      tableElemSize: 1,
      tableBase: baseOp.ptr,
      tableCount: count,
    };
  }

  private detectArm64SignedOffsetJumpTable(
    block: BasicBlockInfo,
    blocks: BasicBlockInfo[],
  ): DetectedSwitch | undefined {
    const ops = block.ops || [];
    const branch = this.findBranchOp(block);
    if (!branch) return undefined;

    const branchReg = this.branchRegister(branch);
    if (typeof branchReg !== "string") return undefined;

    const tableLoad = [...ops].reverse().find((op) =>
      extractMnemonic(op) === "ldrsw" &&
      this.writesRegister(op, branchReg) &&
      this.shiftAmount(op) === 2 &&
      Array.isArray(op.refs)
    );
    const tableRef = tableLoad?.refs?.find((ref) =>
      typeof ref.addr === "number" &&
      String(ref.type || "").toUpperCase() === "DATA"
    );
    if (tableRef?.addr === undefined) return undefined;

    const baseOp = [...ops].reverse().find((op) =>
      extractMnemonic(op) === "adr" && typeof op.ptr === "number"
    );
    if (baseOp?.ptr === undefined) return undefined;

    const bounds = this.switchBounds(block, blocks, ops);
    if (!bounds) return undefined;
    const { defaultAddr, maxVal } = bounds;

    const count = maxVal + 1;
    const tableHex = this.source?.readHex?.(tableRef.addr, count * 4)?.trim() ||
      "";
    if (!/^[0-9a-fA-F]+$/.test(tableHex) || tableHex.length < count * 8) {
      return undefined;
    }

    const cases = [];
    for (let value = 0; value < count; value++) {
      const off = value * 8;
      const unsigned = parseInt(
        tableHex.slice(off + 6, off + 8) +
          tableHex.slice(off + 4, off + 6) +
          tableHex.slice(off + 2, off + 4) +
          tableHex.slice(off, off + 2),
        16,
      );
      const signed = unsigned > 0x7fffffff ? unsigned - 0x100000000 : unsigned;
      cases.push({
        addr: branch.addr,
        value,
        jump: baseOp.ptr + signed,
      });
    }

    return {
      branch,
      minVal: 0,
      maxVal,
      defaultAddr: typeof defaultAddr === "number" ? defaultAddr : undefined,
      cases,
      provenance: "arm64-jump-table",
      tableAddr: tableRef.addr,
      tableElemSize: 4,
      tableBase: baseOp.ptr,
      tableCount: count,
    };
  }

  private switchBounds(
    block: BasicBlockInfo,
    blocks: BasicBlockInfo[],
    ops: InstructionInfo[] = [],
  ) {
    const pred = blocks.find(({ jump, fail }) =>
      jump === block.addr || fail === block.addr
    );
    const maxVal = [...ops, ...(pred?.ops || [])].reverse().find((op) =>
      String(op.type || "").toLowerCase() === "cmp" &&
      typeof op.val === "number"
    )?.val;
    return typeof maxVal === "number" && maxVal >= 1 && maxVal <= 4096
      ? {
        defaultAddr: pred?.jump === block.addr ? pred.fail : pred?.jump,
        maxVal,
      }
      : undefined;
  }

  private findBranchOp(block: BasicBlockInfo): InstructionInfo | undefined {
    return [...(block.ops || [])].reverse().find((op) =>
      extractMnemonic(op) === "br"
    );
  }

  private opexOperand(
    op: InstructionInfo,
    idx: number,
  ): DecodedOperand | undefined {
    const operands = op?.opex?.operands;
    return Array.isArray(operands) ? operands[idx] : undefined;
  }

  /** The register an indirect branch jumps through (opex, then text). */
  private branchRegister(branch: InstructionInfo): string | undefined {
    const o0 = this.opexOperand(branch, 0);
    if (o0?.type === "reg" && typeof o0.value === "string") return o0.value;
    if (typeof branch.reg === "string") return branch.reg;
    return String(branch.opcode || branch.disasm || "").match(
      /^br\s+([wx]\d+)/,
    )?.[1];
  }

  /** Whether the op's destination operand is the given register. */
  private writesRegister(op: InstructionInfo, reg: string): boolean {
    const o0 = this.opexOperand(op, 0);
    if (o0?.type === "reg" && typeof o0.value === "string") {
      return o0.value === reg;
    }
    return String(op.opcode || op.disasm || "").includes(reg);
  }

  /** lsl amount of any shifted operand (opex, then text). */
  private shiftAmount(op: InstructionInfo): number | undefined {
    for (const operand of op?.opex?.operands || []) {
      const shift = operand?.shift;
      if (shift && String(shift.type).toLowerCase() === "lsl") {
        const value = Number(shift.value);
        if (Number.isFinite(value)) return value;
      }
    }
    const m = String(op.opcode || op.disasm || "").match(/lsl\s+(\d+)/);
    return m ? Number(m[1]) : undefined;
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
