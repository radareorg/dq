// src/arch/ArchUtils.ts
// Centralize architecture-specific heuristics (register names, sizes, arg lists, aliases).
import type { IRInstruction } from "../ir/IR.ts";

export const FRAME_ALIASES: Record<string, string[]> = {
  fp: ["x29", "fp"],
  x29: ["x29", "fp"],
  rbp: ["rbp", "bp"],
  ebp: ["ebp", "bp"],
  bp: ["rbp", "bp"],
};

export const STACK_BASES = new Set([
  "sp",
  "x29",
  "fp",
  "rbp",
  "ebp",
  "bp",
  "rsp",
  "esp",
]);
export const LINK_REGS = new Set(["lr"]);

// Condition-flag registers as they appear in ESIL across architectures.
// Used as a fallback when the register profile does not tag flag registers.
export const FLAG_REGS = new Set([
  "nf",
  "zf",
  "cf",
  "vf",
  "pf",
  "sf",
  "of",
  "af",
  "df",
  "tf",
  "nzcv",
  "pstate",
  "cpsr",
  "eflags",
  "rflags",
  "flags",
]);

export function isFlagReg(name: string | undefined): boolean {
  if (!name) return false;
  return FLAG_REGS.has(name.toLowerCase());
}

export function isStackBase(name: string | undefined): boolean {
  if (!name) return false;
  return STACK_BASES.has(name);
}

export function getFrameAliases(base: string): string[] {
  return FRAME_ALIASES[base] || [base];
}

// Frame-pointer style bases; used for canonical stack-slot identity.
const FRAME_BASES = new Set(["fp", "x29", "rbp", "bp"]);

export function isFrameBaseName(name: string): boolean {
  return FRAME_BASES.has(name);
}

/**
 * Canonical name for a stack-base register so slot identities agree across
 * modules regardless of which alias an instruction used.
 */
export function canonicalFrameBase(base: string): string {
  const aliases = getFrameAliases(base);
  if (aliases.includes("fp")) return "fp";
  if (aliases.includes("rbp")) return "rbp";
  return base;
}

// Hardwired zero registers. Register profiles do not tag them, so this is
// static knowledge like the other no-profile fallbacks.
const ZERO_REGS = new Set(["wzr", "xzr", "zero", "$zero"]);

const X86_WIDTH_ALIASES = new Map<string, string>([
  ["rdi", "edi"],
  ["rsi", "esi"],
  ["rdx", "edx"],
  ["rcx", "ecx"],
  ["r8", "r8d"],
  ["r9", "r9d"],
  ["r10", "r10d"],
  ["r11", "r11d"],
  ["r12", "r12d"],
  ["r13", "r13d"],
  ["r14", "r14d"],
  ["r15", "r15d"],
  ["rax", "eax"],
  ["rbx", "ebx"],
  ["rbp", "ebp"],
  ["rsp", "esp"],
]);
for (const [wide, narrow] of [...X86_WIDTH_ALIASES]) {
  X86_WIDTH_ALIASES.set(narrow, wide);
}

/**
 * Smallest value treated as a plausible mapped address when deciding
 * whether a constant may name a symbol/string. Below it, constants are
 * ordinary small integers. A heuristic — section evidence would be
 * better — but at least it lives in one place.
 */
export const MIN_MAPPED_ADDR = 0x10000;

export class ArchModel {
  private argRegs: string[] = [];
  private returnRegs = new Set<string>();
  private returnRegsByIndex = new Map<number, string>();
  private floatingReturnRegsByIndex = new Map<number, string>();
  private primaryReturnRegs = new Set<string>();
  private stackRegs = new Set<string>();
  private baseRegs = new Set<string>();
  private pcRegs = new Set<string>();
  private linkRegs = new Set<string>();
  private flagRegs = new Set<string>();
  private zeroRegs = new Set<string>();
  private aliasGroups = new Map<string, Set<string>>();
  private canonicalByAlias = new Map<string, string>();
  private registerSizes = new Map<string, number>();
  private temporaryRegisters = new Map<string, number>();
  private registerRanges = new Map<string, {
    start: number;
    end: number;
    bank: string;
  }>();
  private registerOverlaps = new Map<string, string[]>();
  private selfReg: string | undefined;
  private hasRegisterProfile = false;
  private diagnostics: string[] = [];

  static fromRadare2(r2?: unknown): ArchModel {
    try {
      const adapter = r2 as {
        createArchModel?: () => ArchModel;
        getRegisterProfile?: () => unknown;
      } | undefined;
      return adapter?.createArchModel?.() ??
        ArchModel.fromRegisterProfile(adapter?.getRegisterProfile?.());
    } catch (_e) {
      return ArchModel.unknown("missing register profile");
    }
  }

  static fromRegisterProfile(profile?: any): ArchModel {
    const model = new ArchModel();
    if (!profile || typeof profile !== "object") {
      return ArchModel.unknown("missing register profile");
    }
    model.hasRegisterProfile = true;

    const aliases = Array.isArray(profile.alias_info) ? profile.alias_info : [];
    const args: Array<{ idx: number; reg: string }> = [];
    for (const entry of aliases) {
      const role = String(entry?.role_str || "");
      const reg = typeof entry?.reg === "string" ? entry.reg : undefined;
      if (!reg) continue;
      const arg = role.match(/^A(\d+)$/);
      if (arg) {
        args.push({ idx: Number(arg[1]), reg });
        continue;
      }
      const result = role.match(/^R(\d+)$/);
      if (result) {
        model.returnRegs.add(reg);
        const index = Number(result[1]);
        model.returnRegsByIndex.set(index, reg);
        if (index === 0) model.primaryReturnRegs.add(reg);
      } else {
        const floatingResult = role.match(/^F(\d+)$/);
        if (floatingResult) {
          model.floatingReturnRegsByIndex.set(Number(floatingResult[1]), reg);
        } else if (role === "SP") model.stackRegs.add(reg);
        else if (role === "BP") model.baseRegs.add(reg);
        else if (role === "PC") model.pcRegs.add(reg);
        else if (role === "LR" || role === "RA") model.linkRegs.add(reg);
      }
    }
    model.argRegs = args.sort((a, b) => a.idx - b.idx).map((a) => a.reg);

    const regs = Array.isArray(profile.reg_info) ? profile.reg_info : [];
    for (const reg of regs) {
      if (
        typeof reg?.name === "string" &&
        String(reg?.type_str || "") === "flg"
      ) {
        model.flagRegs.add(reg.name);
      }
      const names = new Set<string>();
      if (typeof reg?.name === "string") {
        names.add(reg.name);
        // r2 register profiles use offset -1 for hardwired zero storage.
        if (reg.offset === -1) model.zeroRegs.add(reg.name);
        if (typeof reg?.size === "number") {
          model.registerSizes.set(reg.name, reg.size);
        }
        if (
          Number.isSafeInteger(reg.offset) && reg.offset >= 0 &&
          Number.isSafeInteger(reg.size) && reg.size > 0 &&
          Number.isSafeInteger(reg.offset + reg.size)
        ) {
          model.registerRanges.set(reg.name, {
            start: reg.offset,
            end: reg.offset + reg.size,
            bank: String(reg.type_str ?? reg.type ?? ""),
          });
        }
      }
      if (typeof reg?.parent === "string") names.add(reg.parent);
      if (Array.isArray(reg?.aliases)) {
        for (const alias of reg.aliases) {
          if (typeof alias === "string") names.add(alias);
        }
      }
      model.addAliasGroup(names);
      if (typeof reg?.name === "string") {
        const canonical = typeof reg?.parent === "string"
          ? reg.parent
          : reg.name;
        for (const name of names) model.canonicalByAlias.set(name, canonical);
      }
    }

    // Registers that share a profile offset are views of the same storage
    // (e.g. arm64 w8/x8, x86 eax/rax); group them as aliases.
    const byOffset = new Map<string, Array<{ name: string; size: number }>>();
    for (const reg of regs) {
      if (typeof reg?.name !== "string" || typeof reg?.offset !== "number") {
        continue;
      }
      const key = `${String(reg?.type_str ?? reg?.type ?? "")}:${reg.offset}`;
      const group = byOffset.get(key) || [];
      group.push({ name: reg.name, size: Number(reg?.size) || 0 });
      byOffset.set(key, group);
    }
    for (const group of byOffset.values()) {
      if (group.length < 2) continue;
      model.addAliasGroup(new Set(group.map((reg) => reg.name)));
      const widest = group.reduce((a, b) => (b.size > a.size ? b : a)).name;
      for (const reg of group) {
        const current = model.canonicalByAlias.get(reg.name);
        if (current === undefined || current === reg.name) {
          model.canonicalByAlias.set(reg.name, widest);
        }
      }
    }

    for (const reg of [...model.argRegs, ...model.returnRegs]) {
      const alt = ArchModel.fallbackAltWidthReg(reg);
      if (alt) {
        model.addAliasGroup(new Set([reg, alt]));
        model.canonicalByAlias.set(alt, model.canonicalRegister(reg) ?? reg);
      }
    }

    model.initRegisterOverlaps();
    return model;
  }

  /** Reuse physical register facts with independent calling-convention state. */
  copy(): ArchModel {
    const model = Object.assign(new ArchModel(), this);
    model.argRegs = [...this.argRegs];
    model.returnRegs = new Set(this.returnRegs);
    model.returnRegsByIndex = new Map(this.returnRegsByIndex);
    model.primaryReturnRegs = new Set(this.primaryReturnRegs);
    // Applying a convention replaces alias groups rather than editing them.
    model.aliasGroups = new Map(this.aliasGroups);
    model.canonicalByAlias = new Map(this.canonicalByAlias);
    return model;
  }

  /** Index physical overlaps once; calling-convention aliases remain separate. */
  private initRegisterOverlaps(): void {
    const ranges = [...this.registerRanges].map(([name, range], order) => ({
      name,
      ...range,
      order,
      overlaps: [] as number[],
    }));
    const byBank = new Map<string, typeof ranges>();
    for (const range of ranges) {
      const bank = byBank.get(range.bank) ?? [];
      bank.push(range);
      byBank.set(range.bank, bank);
    }
    for (const bank of byBank.values()) {
      bank.sort((left, right) => left.start - right.start);
      for (let i = 0; i < bank.length; i++) {
        const range = bank[i];
        for (let j = i + 1; j < bank.length; j++) {
          const other = bank[j];
          if (other.start >= range.end) break;
          range.overlaps.push(other.order);
          other.overlaps.push(range.order);
        }
      }
    }
    for (const range of ranges) {
      // Preserve profile order independently of the sorted interval search.
      this.registerOverlaps.set(
        range.name,
        range.overlaps.sort((left, right) => left - right).map((order) =>
          ranges[order].name
        ),
      );
    }
  }

  private static unknown(reason: string): ArchModel {
    const model = new ArchModel();
    model.diagnostics.push(`${reason}; argument registers disabled`);
    return model;
  }

  // ---------------------------------------------------------------------------
  // Static name-based fallbacks. This is the ONLY place register-name
  // knowledge may live outside a drpj profile; it is consulted exclusively
  // when no register profile is available.
  // ---------------------------------------------------------------------------

  private static fallbackRegisterSize(tok: string): number {
    if (!tok || typeof tok !== "string") return 64;
    // x86 family
    if (/^r[0-9]+$/i.test(tok)) return 64;
    if (/^r[A-Za-z]+$/i.test(tok)) return 64; // rax, rdi, rsp, rbp
    if (/^e[A-Za-z]+$/i.test(tok)) return 32; // eax, edi
    if (/^[A-Za-z]x$/.test(tok)) return 16; // ax, bx
    if (tok.length === 2 && (tok.endsWith("l") || tok.endsWith("h"))) return 8; // al, ah

    // ARM family
    if (/^x\d+$/i.test(tok)) return 64;
    if (/^w\d+$/i.test(tok)) return 32;
    if (/^(sp|lr|pc|fp|x29)$/i.test(tok)) return 64;
    if (/^(r\d+|r[abcd]x|e[abcd]x)$/i.test(tok)) return 32;

    // default fallback
    return 64;
  }

  private static fallbackAltWidthReg(reg: string): string | undefined {
    if (/^[wx]\d+$/.test(reg)) {
      return (reg[0] === "x" ? "w" : "x") + reg.slice(1);
    }
    return X86_WIDTH_ALIASES.get(reg);
  }

  private static fallbackIsRegisterName(name: string): boolean {
    return /^([wx]\d+|r\d+d?|[er]?[abcd]x|[er]?[sd]i|[er]?[sb]p)$/.test(name);
  }

  /**
   * Override the argument/return registers with a function's actual
   * calling convention (afcrj). The drpj A0..A7 aliases describe only the
   * DEFAULT convention; per-function conventions differ.
   */
  applyCallingConvention(
    args: string[],
    ret?: string,
    self?: string,
    rets?: readonly string[],
  ): void {
    if (args.length > 0) {
      this.argRegs = [...args];
    }
    if (ret) {
      this.returnRegs.add(ret);
      this.returnRegsByIndex.set(0, ret);
      this.primaryReturnRegs.clear();
      this.primaryReturnRegs.add(ret);
    }
    if (rets?.length) {
      this.returnRegsByIndex.clear();
      rets.forEach((register, index) => {
        this.returnRegsByIndex.set(index, register);
        this.returnRegs.add(register);
      });
    }
    // Swift methods receive self in a dedicated register (x20) beyond
    // the plain argument registers; append so argument recovery sees it.
    this.selfReg = self;
    if (self && !this.argRegs.includes(self)) {
      this.argRegs.push(self);
    }
    for (
      const reg of [...args, ...(self ? [self] : []), ...(ret ? [ret] : [])]
    ) {
      const alt = ArchModel.fallbackAltWidthReg(reg);
      if (alt) {
        this.addAliasGroup(new Set([reg, alt]));
        this.canonicalByAlias.set(alt, this.canonicalRegister(reg) ?? reg);
      }
    }
  }

  /**
   * The resolved calling convention passes NO arguments in registers (x86
   * cdecl/stdcall). Register-profile A-slot defaults would otherwise make
   * argument recovery scan general-purpose registers that only carry
   * temporaries.
   */
  clearArgumentRegisters(): void {
    this.argRegs = [];
  }

  /** Register carrying `self` in the current calling convention. */
  selfRegisterName(): string | undefined {
    return this.selfReg;
  }

  canonicalRegister(name: string | undefined): string | undefined {
    if (!name) return undefined;
    return this.canonicalByAlias.get(name) || this.preferredAlias(name);
  }

  getArgumentRegisters(): string[] {
    return [...this.argRegs];
  }

  getDiagnostics(): string[] {
    return [...this.diagnostics];
  }

  hasArgumentRegisterFacts(): boolean {
    return this.argRegs.length > 0;
  }

  argumentIndex(regName: string): number {
    for (let i = 0; i < this.argRegs.length; i++) {
      if (this.sameRegister(this.argRegs[i], regName)) return i;
    }
    return -1;
  }

  /**
   * Whether variadic arguments travel in the ordinary argument registers.
   * True for SysV and Windows x86-64; Apple arm64 spills them to the stack
   * and the model does not know the OS, so arm64 stays conservative.
   */
  passesVarargsInRegisters(): boolean {
    return this.argRegs[0] === "rdi" || this.argRegs[0] === "rcx";
  }

  usesStackArguments(): boolean {
    if (!this.hasRegisterProfile) return false;
    // An empty A-register bank is not enough to imply a native stack ABI.
    // Register VMs such as Hermes expose parameters through bytecode
    // operations (LoadParam) and may have only a PC role in drpj. Requiring an
    // actual stack pointer retains the intended x86 cdecl classification
    // without enabling native stack-temporary rewriting for VM registers.
    if (this.argRegs.length === 0) return this.stackRegs.size > 0;
    const firstArg = this.argRegs[0];
    return /^e[a-z]+$/i.test(firstArg) || this.isM68k() && firstArg === "^-";
  }

  sameRegister(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    const aliases = this.aliasGroups.get(a);
    return aliases ? aliases.has(b) : ArchModel.fallbackAltWidthReg(a) === b;
  }

  /**
   * Whether a write supplies the complete value subsequently read through
   * another register view. Alias equality alone is insufficient: `al` and
   * `rax` share storage, but an `al` write leaves most of `rax` unchanged.
   * ARM64 W-register and x86 32-bit GPR writes are the useful exception: the
   * ISA defines them as zero-extending writes to the corresponding 64-bit
   * register.
   */
  registerWriteDefines(
    written: string | undefined,
    read: string | undefined,
  ): boolean {
    if (!written || !read) return false;
    if (written === read) return true;
    if (!this.sameRegister(written, read)) return false;
    const writtenBits = this.registerBitWidth(written);
    const readBits = this.registerBitWidth(read);
    if (writtenBits === readBits) return true;
    return writtenBits === 32 && readBits === 64 &&
      ArchModel.isZeroExtending32BitView(written, read);
  }

  aliasesOf(regName: string): Set<string> {
    const known = this.aliasGroups.get(regName);
    if (known) return new Set(known);
    const out = new Set([regName]);
    const alt = ArchModel.fallbackAltWidthReg(regName);
    if (alt) out.add(alt);
    return out;
  }

  /** Storage overlap does not imply equivalent views (for example AL/AH). */
  overlappingRegisters(regName: string): Set<string> {
    const overlaps = this.aliasesOf(regName);
    for (const name of this.registerOverlaps.get(regName) ?? []) {
      overlaps.add(name);
    }
    return overlaps;
  }

  /** Bit position of a contained register view, from the native profile. */
  registerBitOffset(view: string, container: string): number | undefined {
    const inner = this.registerRanges.get(view);
    const outer = this.registerRanges.get(container);
    return inner && outer && inner.bank === outer.bank &&
        inner.start >= outer.start && inner.end <= outer.end
      ? inner.start - outer.start
      : undefined;
  }

  /** Replace per-function lifter storage without changing hardware metadata. */
  setTemporaryRegisters(registers: Iterable<readonly [string, number]>): void {
    this.temporaryRegisters = new Map(registers);
  }

  isRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.temporaryRegisters.has(name)) return true;
    if (this.isStm8Temporary(name)) return true;
    // The lifter's swap temporary (x86 `xchg`) behaves like a scratch GPR.
    if (name === "swap") return true;
    if (this.hasRegisterProfile) {
      return this.registerSizes.has(name) || this.aliasGroups.has(name);
    }
    return ArchModel.fallbackIsRegisterName(name);
  }

  isGeneralPurposeRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (!this.isRegister(name)) return false;
    return !this.isStackBase(name) && !this.isProgramCounter(name) &&
      !this.isLinkRegister(name) && !this.isFlagRegister(name);
  }

  /**
   * Whether the platform ABI preserves this register across ordinary calls.
   *
   * radare2's register profile describes overlapping register storage and
   * argument/result roles, but does not currently expose call-preservation
   * roles. Keep the conservative architecture facts centralized here so
   * data-flow clients never infer preservation merely because a register is
   * not an argument or result register.
   */
  /**
   * Registers a call cannot change from the caller's point of view: the
   * callee-saved bank plus the stack and frame pointers, which every ABI
   * restores before returning even though they carry no value of their own.
   */
  isPreservedAcrossCalls(name: string | undefined): boolean {
    return this.isCalleeSavedRegister(name) || this.isStackPointer(name) ||
      this.isFramePointer(name);
  }

  isPreservedByCall(inst: IRInstruction, name: string): boolean {
    const preserved = inst.callStorage?.preservedRegisters;
    return preserved
      ? preserved.some((reg) => this.sameRegister(reg, name))
      : this.isPreservedAcrossCalls(name);
  }

  isCalleeSavedRegister(name: string | undefined): boolean {
    if (!name) return false;
    const canonical = (this.canonicalRegister(name) ?? name).toLowerCase();
    if (this.isBpf()) return /^r[6-9]$/.test(canonical);
    if (this.isM68k()) return /^(?:d[2-7]|a[2-6])$/.test(canonical);

    // AArch64 AAPCS64: x19-x28 are the general-purpose callee-saved bank.
    const arm64 = canonical.match(/^x(\d+)$/);
    if (arm64) {
      const index = Number(arm64[1]);
      return index >= 19 && index <= 28;
    }

    // AAPCS32 and the common SysV x86-64 preserved GPRs. Frame pointers are
    // excluded because they are structural stack bases, not value carriers.
    const arm32 = canonical.match(/^r(\d+)$/);
    if (arm32) {
      const index = Number(arm32[1]);
      return index >= 4 && index <= 11;
    }
    if (["rbx", "r12", "r13", "r14", "r15"].includes(canonical)) {
      return true;
    }

    // RISC-V ABI preserved integer registers.
    return /^s(?:[0-9]|1[01])$/.test(canonical);
  }

  registerBitWidth(name: string | undefined): number {
    if (!name) return 64;
    const temporaryWidth = this.temporaryRegisters.get(name);
    if (temporaryWidth !== undefined) return temporaryWidth;
    if (this.isStm8Temporary(name)) {
      return Number(/(?:lhs|rhs|result)(8|16|32)_/.exec(name)?.[1] ?? 8);
    }
    return this.registerSizes.get(name) ??
      ArchModel.fallbackRegisterSize(name);
  }

  private isStm8Temporary(name: string): boolean {
    return name.startsWith("stm8_") &&
      /^(?:[zncv]|(?:lhs|rhs|result)(?:8|16|32)_[0-9a-f]+)$/.test(
        name.slice(5),
      ) &&
      this.registerSizes.get("a") === 8 &&
      this.registerSizes.get("x") === 16 && this.registerSizes.has("xh") &&
      this.registerSizes.has("cc");
  }

  /** BPF's register roles distinguish it from ARM's numbered registers. */
  isBpf(): boolean {
    return this.hasRegisterProfile && this.stackRegs.has("r10") &&
      this.primaryReturnRegs.has("r0") && this.argRegs[0] === "r1";
  }

  isM68k(): boolean {
    return this.stackRegs.has("a7") && this.programCounterName() === "pc" &&
      this.registerSizes.get("d0") === 32 &&
      this.registerSizes.get("d7") === 32 &&
      this.registerSizes.get("a6") === 32;
  }

  getRegisterSizes(): Map<string, number> {
    return new Map(this.registerSizes);
  }

  /** Register bank supplied by the profile; absent means its kind is unknown. */
  registerBank(name: string): string | undefined {
    return this.registerRanges.get(name)?.bank || undefined;
  }

  stackBaseNames(): string[] {
    if (this.stackRegs.size === 0 && this.baseRegs.size === 0) {
      return Array.from(STACK_BASES);
    }
    const out = new Set<string>();
    for (const reg of [...this.stackRegs, ...this.baseRegs]) {
      for (const alias of this.aliasesOf(reg)) out.add(alias);
    }
    return Array.from(out);
  }

  returnRegisterAliases(): string[] {
    if (this.returnRegs.size === 0) {
      if (this.hasRegisterProfile) return [];
      return ["x0", "w0", "r0", "eax", "rax"];
    }
    const out = new Set<string>();
    for (const reg of this.returnRegs) {
      for (const alias of this.aliasesOf(reg)) out.add(alias);
    }
    return Array.from(out);
  }

  /** Ordered ABI result slots (`R0`, `R1`, ...) without width aliases. */
  returnValueRegisters(): string[] {
    const out: string[] = [];
    for (let index = 0;; index++) {
      const register = this.returnRegsByIndex.get(index);
      if (!register) break;
      out.push(register);
    }
    return out;
  }

  /** Aliases of the scalar/first return register (`R0`). */
  primaryReturnRegisterAliases(): string[] {
    if (this.primaryReturnRegs.size === 0) {
      if (this.hasRegisterProfile) return [];
      return ["x0", "w0", "r0", "eax", "rax"];
    }
    const out = new Set<string>();
    for (const reg of this.primaryReturnRegs) {
      for (const alias of this.aliasesOf(reg)) out.add(alias);
    }
    return Array.from(out);
  }

  /**
   * ABI storage for a scalar call result of `type`. Floating-point results use
   * the profile's F0 bank at the matching width; all other scalar results use
   * the ordinary R0 bank. Void has no result storage.
   */
  returnStorageForType(
    type:
      | string
      | { name?: string; size?: number; isPointer?: boolean }
      | undefined,
  ): string | undefined {
    const name = typeof type === "string" ? type : type?.name;
    const normalized = String(name || "").replace(/\b(?:const|volatile)\b/g, "")
      .replace(/\s+/g, " ").trim().toLowerCase();
    if (normalized === "void") return undefined;

    const floatingBits = !type || (typeof type !== "string" && type.isPointer)
      ? undefined
      : /^(?:jfloat|float|float32_t|_float32)$/.test(normalized)
      ? 32
      : /^(?:jdouble|double|floating_point|float64_t|_float64)$/.test(
          normalized,
        )
      ? 64
      : undefined;
    if (floatingBits !== undefined) {
      const floating = this.floatingReturnRegsByIndex.get(0);
      if (floating) {
        const widthAlias = Array.from(this.aliasesOf(floating)).find((alias) =>
          this.registerBitWidth(alias) === floatingBits
        );
        return widthAlias ?? floating;
      }
    }

    return this.returnRegsByIndex.get(0) ??
      this.primaryReturnRegs.values().next().value ??
      "x0";
  }

  /** Exact-width spellings that can read a call result stored in `register`. */
  returnStorageAliases(register: string): string[] {
    const floating = this.floatingReturnRegsByIndex.get(0);
    if (!floating || !this.sameRegister(floating, register)) {
      return Array.from(this.aliasesOf(register));
    }
    const bits = this.registerBitWidth(register);
    return Array.from(this.aliasesOf(register)).filter((alias) =>
      this.registerBitWidth(alias) === bits
    );
  }

  isPrimaryReturnRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.primaryReturnRegs.size === 0) {
      return !this.hasRegisterProfile && isReturnReg(name);
    }
    for (const reg of this.primaryReturnRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isReturnRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.returnRegs.size === 0) {
      return !this.hasRegisterProfile && isReturnReg(name);
    }
    for (const reg of this.returnRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isStackBase(name: string | undefined): boolean {
    return this.isStackPointer(name) || this.isFramePointer(name);
  }

  isStackPointer(name: string | undefined): boolean {
    if (!name) return false;
    if (this.stackRegs.size === 0) return ["sp", "rsp", "esp"].includes(name);
    for (const reg of this.stackRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isFramePointer(name: string | undefined): boolean {
    if (!name) return false;
    if (this.baseRegs.size === 0) {
      return ["fp", "x29", "rbp", "ebp", "bp"].includes(name);
    }
    for (const reg of this.baseRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isLinkRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.linkRegs.size === 0) return LINK_REGS.has(name);
    for (const reg of this.linkRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isFlagRegister(name: string | undefined): boolean {
    if (!name) return false;
    return this.flagRegs.has(name) || isFlagReg(name);
  }

  isProgramCounter(name: string | undefined): boolean {
    if (!name) return false;
    if (this.pcRegs.size === 0) return isProgramCounterReg(name);
    for (const reg of this.pcRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  /** Profile name of the program counter ("pc" when no profile). */
  programCounterName(): string {
    const pc = this.pcRegs.values().next().value as string | undefined;
    return pc ?? "pc";
  }

  isZeroRegister(name: string | undefined): boolean {
    if (!name) return false;
    return ZERO_REGS.has(name.toLowerCase()) || this.zeroRegs.has(name);
  }

  /** Size in bytes of one stack argument slot (pointer width of SP). */
  stackSlotSize(): number {
    const sp = this.stackRegs.values().next().value as string | undefined;
    return this.pointerSizeForRegister(sp ?? "sp");
  }

  isPrologueOrSpecialRegister(name: string | undefined): boolean {
    if (!name) return false;
    return this.isStackBase(name) || this.isLinkRegister(name) ||
      this.isProgramCounter(name) || this.isReturnRegister(name);
  }

  pointerSizeForRegister(name: string | undefined): number {
    const canonical = this.canonicalRegister(name);
    const known = canonical ? this.registerSizes.get(canonical) : undefined;
    const bits = known ?? ArchModel.fallbackRegisterSize(name || "");
    return Math.max(1, Math.ceil(bits / 8));
  }

  private static isZeroExtending32BitView(
    written: string,
    read: string,
  ): boolean {
    const arm = written.match(/^w(\d+)$/i);
    if (arm && read.toLowerCase() === `x${arm[1]}`) return true;
    const numberedX86 = written.match(/^r(\d+)d$/i);
    if (numberedX86 && read.toLowerCase() === `r${numberedX86[1]}`) {
      return true;
    }
    const legacyX86: Record<string, string> = {
      eax: "rax",
      ebx: "rbx",
      ecx: "rcx",
      edx: "rdx",
      edi: "rdi",
      esi: "rsi",
      ebp: "rbp",
      esp: "rsp",
    };
    return legacyX86[written.toLowerCase()] === read.toLowerCase();
  }

  private addAliasGroup(names: Set<string>): void {
    if (names.size === 0) return;
    const merged = new Set<string>(names);
    for (const name of names) {
      const existing = this.aliasGroups.get(name);
      if (existing) {
        for (const alias of existing) merged.add(alias);
      }
    }
    for (const name of merged) this.aliasGroups.set(name, merged);
  }

  private preferredAlias(name: string): string {
    if (/^w\d+$/.test(name)) return "x" + name.slice(1);
    if (/^e([abcd]x|[sd]i|[sb]p)$/i.test(name)) return "r" + name.slice(1);
    if (/^r\d+d$/i.test(name)) return name.slice(0, -1);
    return name;
  }
}

// Name fallback used only when no register profile is available. Never
// include GPRs here (e.g. r15 is a general-purpose register on x86-64).
export function isProgramCounterReg(name: string | undefined): boolean {
  if (!name) return false;
  const pc = ["pc", "rip", "eip"];
  return pc.includes(name);
}

export function isReturnReg(name: string | undefined): boolean {
  if (!name) return false;
  return ["x0", "w0", "r0", "eax", "rax"].includes(name);
}
