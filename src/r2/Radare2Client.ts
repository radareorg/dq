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

import { R2Pipe } from "../r2pipe.ts";
declare var r2: R2Pipe;
// import * as r2pipe from "../r2pipe.ts";
import { Logger } from "../utils/Logger.ts";
import {
  FunctionCFG,
  FunctionInfo,
  Radare2Interface,
} from "./RadareInterface.ts";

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
    const blocks = this.enrichOpsWithStructuredOperands(
      func.blocks || [],
      addr,
    );
    return {
      blocks: blocks.map((b: any) => {
        const succs = Array.isArray(b.succs)
          ? b.succs.filter((addr: unknown) => typeof addr === "number")
          : [];
        return {
          addr: b.addr,
          size: b.size,
          jump: typeof b.jump === "number" ? b.jump : undefined,
          fail: typeof b.fail === "number" ? b.fail : undefined,
          ops: b.ops || [],
          succs,
          rawSwitchOp: b.switch_op || b.switchop,
          provenance: ["r2-agfj"],
        };
      }),
    };
  }

  getOpsAt(addr: number, count: number): any[] {
    const ops = this.cmdJson(`aoj ${count} @ 0x${addr.toString(16)}`);
    return Array.isArray(ops) ? ops : [];
  }

  readHex(addr: number, size: number): string {
    return this.cmd(`p8 ${size} @ 0x${addr.toString(16)}`).trim();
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
