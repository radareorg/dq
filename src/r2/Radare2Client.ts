// src/r2/Radare2Client.ts
// -----------------------------------------------------------------------------
// Wrapper around r2pipe to provide high-level methods for radare2 analysis
// Commands used:
//  • aaa       – analyze all
//  • aflj      – list functions (JSON)
//  • agfj      – function CFG (JSON)
//  • drpj      – register profile (JSON)
//  • afvj      – function variables/types (JSON)
//  • izj       – strings (JSON)
//  • CCj       – comments (JSON)
// -----------------------------------------------------------------------------

import { R2Pipe } from "../r2pipe.js";
declare var r2: R2Pipe;
// import * as r2pipe from "../r2pipe.js";
import { Logger } from "../utils/Logger.js";
import {
  FunctionCFG,
  FunctionInfo,
  Radare2Interface,
} from "./RadareInterface.js";

export class Radare2Client implements Radare2Interface {
  private r2!: any;
  private log = new Logger("r2");

  /**
   * Read a radare2 variable/value using the `%` command, e.g. `%ENVNAME`.
   * Returns the trimmed string or undefined if unavailable.
   */
  getVar(name: string): string | undefined {
    try {
      this.r2 = r2;
      const out = this.r2.cmd("%" + String(name));
      const s = (out || "").trim();
      return s.length ? s : undefined;
    } catch (_e) {
      return undefined;
    }
  }

  /** Open a binary (file path) in radare2. */
  openBinary(path: string): void {
    this.log.info(`Opening binary: ${path}`);
    this.r2 = r2;
    console.log("OPENING");
    console.log(this.r2.cmd("x"));
  }
  constructor() {
    this.r2 = r2;
  }

  /** Run full analysis (`aaa`). */
  analyzeAll(): void {
    this.log.info("Running analysis: aaa");
    this.cmd("aaa 2> /dev/null");
  }

  /** List all functions via `aflj` (JSON). */
  getFunctions(): FunctionInfo[] {
    this.log.info("Fetching functions: aflj");
    const list = this.cmdJson("aflj") || [];
    return list.map((f: any) => ({
      name: f.name,
      addr: f.addr,
      size: f.size,
      callconv: f.callconv || f.callconv_name || "unknown",
    }));
  }

  /**
   * Get a function's CFG via `agfj @ addr` (JSON).
   * Returns basic blocks with their ops and successors.
   */
  getFunctionCFG(addr: number): FunctionCFG {
    this.log.info(`Fetching CFG for function @0x${addr.toString(16)}: agfj`);
    const arr = this.cmdJson(`agfj @ 0x${addr.toString(16)}`);
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error(`No CFG data for function at 0x${addr.toString(16)}`);
    }
    const func = arr[0];
    const blocks = this.augmentMissingNearBranchTargets(
      this.augmentSwitchBlocks(
        this.enrichOpsWithStructuredOperands(func.blocks || [], addr),
      ),
    );
    const blockAddrs = new Set(blocks.map((b: any) => b.addr));
    return {
      blocks: blocks.map((b: any) => {
        const succs = Array.isArray(b.succs)
          ? b.succs.filter((addr: number) => blockAddrs.has(addr))
          : [];
        const lastOp = b.ops?.[b.ops.length - 1];
        const lastType = String(lastOp?.type || "").toLowerCase();
        const lastMnemonic = String(lastOp?.opcode || lastOp?.disasm || "")
          .split(/\s+/)[0]
          .toLowerCase();
        const endsInBranch = lastType === "jmp" || lastType === "cjmp" ||
          /^(b|b\.[a-z]+|j[a-z]+)$/.test(lastMnemonic);
        if (endsInBranch) {
          for (const target of [b.jump, b.fail]) {
            if (
              typeof target === "number" && blockAddrs.has(target) &&
              !succs.includes(target)
            ) {
              succs.push(target);
            }
          }
        }
        const sw = b.switch_op || b.switchop;
        const defaultAddr = sw?.def_val ?? sw?.defval;
        const switchOp = sw
          ? {
            addr: sw.addr,
            minVal: sw.min_val ?? sw.minval ?? 0,
            maxVal: sw.max_val ?? sw.maxval ?? 0,
            defaultAddr: typeof defaultAddr === "number" &&
                Number.isSafeInteger(defaultAddr) && defaultAddr >= 0
              ? defaultAddr
              : undefined,
            cases: Array.isArray(sw.cases)
              ? sw.cases
                .filter((c: any) =>
                  typeof c.value === "number" && typeof c.jump === "number"
                )
                .map((c: any) => ({
                  addr: typeof c.addr === "number" ? c.addr : c.jump,
                  value: c.value,
                  jump: c.jump,
                }))
              : [],
          }
          : undefined;
        return {
          addr: b.addr,
          ops: b.ops || [],
          succs,
          switchOp,
        };
      }),
    };
  }

  private enrichOpsWithStructuredOperands(blocks: any[], addr: number): any[] {
    const opCount = blocks.reduce(
      (count, block) =>
        count + (Array.isArray(block.ops) ? block.ops.length : 0),
      0,
    );
    if (opCount === 0) return blocks;

    const structured = this.structuredOpsByAddress(addr, opCount + 32);
    if (structured.size === 0) return blocks;

    return blocks.map((block) => ({
      ...block,
      ops: (block.ops || []).map((op: any) =>
        this.mergeStructuredOp(op, structured)
      ),
    }));
  }

  private structuredOpsByAddress(
    addr: number,
    count: number,
  ): Map<number, any> {
    const ops = this.cmdJson(`aoj ${count} @ 0x${addr.toString(16)}`);
    const byAddress = new Map<number, any>();
    if (!Array.isArray(ops)) return byAddress;
    for (const op of ops) {
      const opAddr = op?.addr ?? op?.offset;
      if (typeof opAddr === "number") byAddress.set(opAddr, op);
    }
    return byAddress;
  }

  private mergeStructuredOp(op: any, structured: Map<number, any>): any {
    const opAddr = op?.addr ?? op?.offset;
    const match = typeof opAddr === "number"
      ? structured.get(opAddr)
      : undefined;
    if (!match) return op;
    return {
      ...op,
      mnemonic: op.mnemonic ?? match.mnemonic,
      type: op.type ?? match.type,
      cond: op.cond ?? match.cond,
      opex: op.opex ?? match.opex,
    };
  }

  private augmentSwitchBlocks(blocks: any[]): any[] {
    const out = blocks.map((b: any) => ({ ...b, ops: [...(b.ops || [])] }));
    const existing = new Set(out.map((b: any) => b.addr));

    for (const block of out) {
      if (!Array.isArray(block.ops)) {
        continue;
      }
      const detected = this.detectArm64SignedOffsetJumpTable(block, out) ||
        this.detectArm64ByteJumpTable(block, out);
      if (!detected) {
        const existingSwitch = block.switch_op || block.switchop;
        if (existingSwitch?.cases?.length) {
          this.materializeSwitchCases(
            block,
            out,
            existing,
            existingSwitch.cases,
          );
        }
        continue;
      }

      const brEnd = detected.branch.addr + (detected.branch.size || 4);
      block.ops = block.ops.filter((op: any) => op.addr < brEnd);
      block.size = brEnd - block.addr;
      block.jump = undefined;
      block.fail = undefined;
      block.succs = detected.cases.map((c) => c.jump);
      block.switchop = {
        addr: detected.branch.addr,
        minval: detected.minVal,
        maxval: detected.maxVal,
        defval: detected.defaultAddr,
        cases: detected.cases,
      };

      for (const target of new Set(detected.cases.map((c) => c.jump))) {
        this.materializeBlockAt(target, out, existing, detected.cases);
      }
    }

    return out.sort((a: any, b: any) => a.addr - b.addr);
  }

  private materializeSwitchCases(
    block: any,
    out: any[],
    existing: Set<number>,
    cases: Array<{ value: number; jump: number }>,
  ): void {
    const branch = [...(block.ops || [])].reverse().find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "br"
    );
    if (branch) {
      const brEnd = branch.addr + (branch.size || 4);
      block.ops = block.ops.filter((op: any) => op.addr < brEnd);
      block.size = brEnd - block.addr;
    }
    block.succs = cases.map((c) => c.jump);

    for (const target of new Set(cases.map((c) => c.jump))) {
      this.materializeBlockAt(target, out, existing, cases);
    }
  }

  private augmentMissingNearBranchTargets(blocks: any[]): any[] {
    const out = blocks;
    const existing = new Set(out.map((b: any) => b.addr));
    const minAddr = out.reduce(
      (min: number, b: any) => Math.min(min, b.addr || min),
      Number.POSITIVE_INFINITY,
    );
    const maxEnd = out.reduce(
      (max: number, b: any) => Math.max(max, (b.addr || 0) + (b.size || 0)),
      0,
    );

    for (const block of [...out]) {
      for (const target of [block.jump, block.fail]) {
        if (
          typeof target !== "number" ||
          existing.has(target) ||
          target < minAddr ||
          target > maxEnd + 0x80
        ) {
          continue;
        }
        this.materializeLinearBlockAt(target, out, existing, maxEnd + 0x80);
      }
    }

    return out.sort((a: any, b: any) => a.addr - b.addr);
  }

  private materializeLinearBlockAt(
    target: number,
    out: any[],
    existing: Set<number>,
    maxAddr: number,
  ): void {
    if (existing.has(target)) return;
    const rawOps = this.cmdJson(`aoj 32 @ 0x${target.toString(16)}`) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;

    const ops = [];
    for (const op of rawOps) {
      if (
        typeof op.addr === "number" && (op.addr < target || op.addr > maxAddr)
      ) {
        break;
      }
      const type = String(op.type || "").toLowerCase();
      const mnemonic = String(op.mnemonic || op.opcode || "")
        .split(/\s+/)[0]
        .toLowerCase();
      if (type === "ill" || type === "invalid" || mnemonic === "int3") {
        break;
      }
      ops.push(op);
      if (
        type === "ret" ||
        type === "jmp" ||
        type === "cjmp" ||
        /^(ret|b|b\.[a-z]+|j[a-z]+)$/.test(mnemonic)
      ) {
        break;
      }
    }
    if (ops.length === 0) return;

    const last = ops[ops.length - 1];
    const end = (last.addr || target) + (last.size || 1);
    out.push({
      addr: target,
      size: end - target,
      jump: typeof last.jump === "number" ? last.jump : undefined,
      fail: typeof last.fail === "number" ? last.fail : undefined,
      ops,
    });
    existing.add(target);
  }

  private materializeBlockAt(
    target: number,
    out: any[],
    existing: Set<number>,
    cases: Array<{ value: number; jump: number }>,
  ): void {
    if (existing.has(target)) return;
    const allTargets = Array.from(new Set(cases.map((c) => c.jump))).sort((
      a,
      b,
    ) => a - b);
    const nextTarget = allTargets.find((addr) => addr > target);
    const rawOps = this.cmdJson(`aoj 16 @ 0x${target.toString(16)}`) || [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) return;
    const ops = rawOps.filter((op: any) =>
      typeof op.addr !== "number" || nextTarget === undefined ||
      op.addr < nextTarget
    );
    if (ops.length === 0) return;

    const last = ops[ops.length - 1];
    const end = (last.addr || target) + (last.size || 4);
    out.push({
      addr: target,
      size: end - target,
      jump: typeof last.jump === "number" ? last.jump : undefined,
      fail: typeof last.fail === "number" ? last.fail : undefined,
      ops,
    });
    existing.add(target);
  }

  private detectArm64ByteJumpTable(
    block: any,
    blocks: any[],
  ): {
    branch: any;
    minVal: number;
    maxVal: number;
    defaultAddr?: number;
    cases: Array<{ addr: number; value: number; jump: number }>;
  } | undefined {
    const ops = block.ops || [];
    const branch = [...ops].reverse().find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "br"
    );
    if (!branch) return undefined;
    const branchReg = branch.reg ||
      String(branch.opcode || branch.disasm || "").match(/^br\s+([wx]\d+)/)
        ?.[1];
    if (typeof branchReg !== "string") return undefined;

    const pred = blocks.find((b: any) =>
      b.jump === block.addr || b.fail === block.addr
    );
    const defaultAddr = pred?.jump === block.addr ? pred?.fail : pred?.jump;
    const cmp = [...(pred?.ops || [])].reverse().find((op: any) =>
      String(op.type || "").toLowerCase() === "cmp" &&
      typeof op.val === "number"
    );
    const maxVal = cmp?.val;
    if (typeof maxVal !== "number" || maxVal < 1 || maxVal > 4096) {
      return undefined;
    }

    const baseOp = ops.find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "adr" &&
      String(op.opcode || op.disasm || "").includes(branchReg) &&
      typeof op.ptr === "number"
    );
    const tableOp = ops.find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "ldrb" &&
      Array.isArray(op.refs)
    );
    const tableRef = tableOp?.refs?.find((ref: any) =>
      typeof ref.addr === "number" &&
      String(ref.type || "").toUpperCase() === "DATA"
    );
    const scaledAdd = ops.find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "add" &&
      String(op.opcode || op.disasm || "").includes(branchReg) &&
      String(op.opcode || op.disasm || "").includes("lsl")
    );
    const shift = Number(
      String(scaledAdd?.opcode || scaledAdd?.disasm || "").match(/lsl\s+(\d+)/)
        ?.[1] || 0,
    );
    if (!baseOp || !tableRef || shift < 1 || shift > 4) return undefined;

    const count = maxVal + 1;
    const tableHex = this.cmd(`p8 ${count} @ 0x${tableRef.addr.toString(16)}`)
      .trim();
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
    };
  }

  private detectArm64SignedOffsetJumpTable(
    block: any,
    blocks: any[],
  ): {
    branch: any;
    minVal: number;
    maxVal: number;
    defaultAddr?: number;
    cases: Array<{ addr: number; value: number; jump: number }>;
  } | undefined {
    const ops = block.ops || [];
    const branch = [...ops].reverse().find((op: any) =>
      String(op.mnemonic || op.opcode || "").split(/\s+/)[0] === "br"
    );
    if (!branch) return undefined;

    const branchReg = String(branch.opcode || branch.disasm || "").match(
      /^br\s+([wx]\d+)/,
    )?.[1];
    if (typeof branchReg !== "string") return undefined;

    const tableLoad = [...ops].reverse().find((op: any) => {
      const text = String(op.opcode || op.disasm || "");
      return text.startsWith("ldrsw ") &&
        text.includes(branchReg) &&
        text.includes("lsl 2") &&
        Array.isArray(op.refs);
    });
    const tableRef = tableLoad?.refs?.find((ref: any) =>
      typeof ref.addr === "number" &&
      String(ref.type || "").toUpperCase() === "DATA"
    );
    if (!tableRef) return undefined;

    const baseOp = [...ops].reverse().find((op: any) => {
      const text = String(op.opcode || op.disasm || "");
      return text.startsWith("adr ") && typeof op.ptr === "number";
    });
    if (!baseOp) return undefined;

    const pred = blocks.find((b: any) =>
      b.jump === block.addr || b.fail === block.addr
    );
    const defaultAddr = pred?.jump === block.addr ? pred?.fail : pred?.jump;

    const cmp = [...ops, ...(pred?.ops || [])].reverse().find((op: any) =>
      String(op.type || "").toLowerCase() === "cmp" &&
      typeof op.val === "number"
    );
    const maxVal = cmp?.val;
    if (typeof maxVal !== "number" || maxVal < 1 || maxVal > 4096) {
      return undefined;
    }

    const count = maxVal + 1;
    const tableHex = this.cmd(
      `p8 ${count * 4} @ 0x${tableRef.addr.toString(16)}`,
    ).trim();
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
    };
  }

  /** Fetch register profile (`drpj` JSON). */
  getRegisterProfile(): any {
    this.log.info("Fetching register profile: drpj");
    return this.cmdJson("drpj");
  }

  /** Fetch function variables & types (`afvj @ addr` JSON). */
  getFunctionVars(addr: number): any[] {
    this.log.info(`Fetching vars for function @0x${addr.toString(16)}: afvj`);
    const v = this.cmdJson(`afvj @ 0x${addr.toString(16)}`);
    if (!v) return [];
    if (Array.isArray(v)) return v;
    const out: any[] = [];
    const add = (arr?: any[]) => {
      if (!arr) return;
      for (const it of arr) out.push(it);
    };
    add(v.reg);
    add(v.sp);
    add(v.bp);
    return out;
  }

  /** Fetch all strings (`izj` JSON). */
  getStrings(): { vaddr: number; string: string }[] {
    this.log.info("Fetching strings: izj");
    return this.cmdJson("izj") || [];
  }

  /** Get the string at a specific address (psj @ addr) or from cached strings. */
  getStringAt(addr: number): { string: string; offset?: number } | null {
    // simple cache
    if (!(this as any)._stringCache) {
      (this as any)._stringCache = new Map<number, any>();
    }
    const cache: Map<number, any> = (this as any)._stringCache;
    if (cache.has(addr)) return cache.get(addr);

    this.log.info(`Querying string at 0x${addr.toString(16)}: psj`);
    // Try direct psj command
    try {
      const out = this.cmdJson(`psj @ 0x${addr.toString(16)}`);
      if (out && out.string) {
        cache.set(addr, { string: out.string, offset: out.offset });
        return cache.get(addr);
      }
    } catch (e) {
      this.log.debug(`psj failed: ${e}`);
    }

    // Fallback: search iz strings
    const iz = this.getStrings();
    for (const s of iz) {
      if (s.vaddr === addr) {
        cache.set(addr, { string: s.string });
        return cache.get(addr);
      }
    }

    cache.set(addr, null);
    return null;
  }

  /** Try to resolve a symbol or flag name at a given address (fd. / isq.). */
  getNameAt(addr: number): string | null {
    // Validate address: must be a finite positive number within 64-bit range
    // Skip invalid addresses like NaN, Infinity, negative, or > 2^48 (typical max user address)
    if (
      !Number.isFinite(addr) ||
      addr < 0 ||
      addr > 0xFFFFFFFFFFFF // 48-bit max reasonable address
    ) {
      this.log.debug(
        `getNameAt: skipping invalid address 0x${addr.toString(16)}`,
      );
      return null;
    }
    // cache
    if (!(this as any)._nameCache) {
      (this as any)._nameCache = new Map<number, string | null>();
    }
    const cache: Map<number, string | null> = (this as any)._nameCache;
    if (cache.has(addr)) return cache.get(addr) || null;

    this.log.info(`Querying name at 0x${addr.toString(16)}: fdj/isj/isq.`);
    // Try symbol JSON (isj) first - contains imports and symbols
    try {
      const is = this.cmdJson(`isj @ 0x${addr.toString(16)}`);
      if (Array.isArray(is) && is.length > 0) {
        let pick: string | null = null;
        for (const s of is) {
          if (!s || !s.name) continue;
          if (
            typeof s.name === "string" &&
            (s.name.startsWith("sym.imp") || s.name.startsWith("sym."))
          ) {
            pick = s.name;
            break;
          }
          if (typeof s.name === "string" && s.name.includes("printf")) {
            pick = s.name;
            break;
          }
        }
        if (!pick && is[0].name) pick = is[0].name;
        if (pick) {
          cache.set(addr, pick);
          return pick;
        }
      }
    } catch (e) {
      this.log.debug(`isj failed: ${e}`);
    }

    // Then try flags JSON (fdj)
    try {
      const fd = this.cmdJson(`fdj @ 0x${addr.toString(16)}`);
      if (Array.isArray(fd) && fd.length > 0) {
        // Prefer an import/symbol-like flag name
        let pick: string | null = null;
        for (const f of fd) {
          if (!f || !f.name) continue;
          if (
            typeof f.name === "string" &&
            (f.name.startsWith("sym.imp") || f.name.startsWith("sym."))
          ) {
            pick = f.name;
            break;
          }
          if (typeof f.name === "string" && f.name.includes("printf")) {
            pick = f.name;
            break;
          }
        }
        if (!pick && fd[0].name) pick = fd[0].name;
        if (pick) {
          cache.set(addr, pick);
          return pick;
        }
      }
    } catch (e) {
      this.log.debug(`fdj failed: ${e}`);
    }

    // Fallback: run isq. and parse plain text output
    try {
      const out = this.cmd(`isq. @ 0x${addr.toString(16)}`);
      // expected format: '0xADDR 0 imp.printf'
      const m = out.match(/\S+\s+\d+\s+(\S+)/);
      if (m) {
        cache.set(addr, m[1]);
        return m[1];
      }
    } catch (e) {
      this.log.debug(`isq. failed: ${e}`);
    }

    cache.set(addr, null);
    return null;
  }

  /** Fetch comments (`CCj` JSON). */
  getComments(): { addr: number; comment: string }[] {
    this.log.info("Fetching comments: CCj");
    const result = this.cmdJson("CCj");
    if (!result || !Array.isArray(result)) {
      return [];
    }
    return result;
  }

  /** Fetch function type metadata via 'tfj' (JSON). */
  getFunctionTypesJson(): any {
    if ((this as any)._functionTypes) return (this as any)._functionTypes;
    this.log.info("Fetching function types: tfj");
    const out = this.cmdJson("tfj");
    let res: any = null;
    if (!out) res = null;
    else if (Array.isArray(out)) res = out;
    else if (out.types) res = out.types;
    else res = out;
    (this as any)._functionTypes = res;
    // build lookup map by name for convenience
    try {
      const m = new Map<string, any>();
      if (res) {
        if (Array.isArray(res)) {
          for (const t of res) if (t && t.name) m.set(String(t.name), t);
        } else if (typeof res === "object") {
          for (const k of Object.keys(res)) {
            const t = res[k];
            if (t && t.name) m.set(String(t.name), t);
          }
        }
      }
      (this as any)._functionTypeMap = m;
    } catch (e) {}
    return res;
  }

  /** Fetch C declarations for function types via 'tfc'. */
  getFunctionTypesC(): string {
    if ((this as any)._functionTypesC) return (this as any)._functionTypesC;
    this.log.info("Fetching function types as C: tfc");
    try {
      const s = this.cmd("tfc");
      (this as any)._functionTypesC = s;
      return s;
    } catch (e) {
      this.log.debug("tfc failed: " + e);
      return "";
    }
  }

  /** Lookup a function type by name (using loaded tfj). */
  getFunctionType(name: string | number): any {
    // ensure tfj loaded
    this.getFunctionTypesJson();
    const m: Map<string, any> = (this as any)._functionTypeMap || new Map();
    if (typeof name === "number") {
      // try to resolve name from address
      const nm = this.getNameAt?.(name);
      if (nm && m.has(nm)) return m.get(nm);
      const short = nm
        ? nm.replace(/^sym\.imp\./, "").replace(/^sym\./, "")
        : undefined;
      if (short && m.has(short)) return m.get(short);
      return null;
    }
    let s = String(name);
    if (m.has(s)) return m.get(s);
    // try stripping common prefixes
    s = s.replace(/^sym\.imp\./, "").replace(/^sym\./, "");
    if (m.has(s)) return m.get(s);
    // try by contains
    for (const [k, v] of m.entries()) {
      if (k && s && k.indexOf(s) >= 0) return v;
    }
    return null;
  }

  /** Fetch struct metadata via 'tsj' (JSON). */
  getStructsJson(): any {
    if ((this as any)._structs) return (this as any)._structs;
    this.log.info("Fetching structs: tsj");
    const out = this.cmdJson("tsj");
    (this as any)._structs = out;
    return out;
  }

  /** Fetch struct declarations as C via 'tsc'. */
  getStructsC(): string {
    if ((this as any)._structsC) return (this as any)._structsC;
    this.log.info("Fetching structs as C: tsc");
    try {
      const s = this.cmd("tsc");
      (this as any)._structsC = s;
      return s;
    } catch (e) {
      this.log.debug("tsc failed: " + e);
      return "";
    }
  }

  /** Fetch enum metadata via 'tej' (JSON). */
  getEnumsJson(): any {
    if ((this as any)._enums) return (this as any)._enums;
    this.log.info("Fetching enums: tej");
    const out = this.cmdJson("tej");
    (this as any)._enums = out;
    // build reverse mapping value->name
    try {
      const rev = new Map<number | string, string>();
      if (out && typeof out === "object") {
        for (const ename of Object.keys(out)) {
          const members = out[ename];
          if (!members || typeof members !== "object") continue;
          for (const mname of Object.keys(members)) {
            const val = members[mname];
            if (
              typeof val === "number" ||
              (typeof val === "string" && !isNaN(Number(val)))
            ) {
              rev.set(Number(val), `${ename}::${mname}`);
            }
          }
        }
      }
      (this as any)._enumReverse = rev;
    } catch (e) {}
    return out;
  }

  /** Fetch enum declarations as C via 'tec'. */
  getEnumsC(): string {
    if ((this as any)._enumsC) return (this as any)._enumsC;
    this.log.info("Fetching enums as C: tec");
    try {
      const s = this.cmd("tec");
      (this as any)._enumsC = s;
      return s;
    } catch (e) {
      this.log.debug("tec failed: " + e);
      return "";
    }
  }

  /** Lookup enum member name for a numeric value if available. */
  getEnumNameForValue(value: number | bigint): string | undefined {
    this.getEnumsJson();
    const rev: Map<number | string, string> = (this as any)._enumReverse;
    if (!rev) return undefined;
    const v = Number(value);
    return rev.get(v) || undefined;
  }

  /** Execute a radare2 command, returning raw string output. */
  private cmd(cmd: string): string {
    this.r2 = r2;
    return this.r2.cmd(cmd);
  }

  /** Execute a radare2 JSON command and parse the result. */
  private cmdJson(cmd: string): any {
    const out = this.cmd(cmd);
    try {
      return JSON.parse(out);
    } catch (e) {
      this.log.error(`Failed to parse JSON from '${cmd}': ${e}`);
      return null;
    }
  }

  /** Return current seek/offset as number (or null on failure). */
  getCurrentOffset(): number | null {
    try {
      const out = this.cmd("s");
      if (!out) return null;
      // Look for hex pattern
      const m = out.match(/0x[0-9a-fA-F]+/);
      if (m) return Number(m[0]);
      const n = Number(out.trim());
      if (!isNaN(n)) return n;
      return null;
    } catch (e) {
      this.log.debug("getCurrentOffset failed: " + e);
      return null;
    }
  }
}
