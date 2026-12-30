// src/arch/ArchUtils.ts
// Centralize architecture-specific heuristics (register names, sizes, arg lists, aliases).
import type { IRInstruction } from "../ir/IR.ts";
import type {
  FunctionConvention,
  SignatureArgument,
} from "../r2/RadareInterface.ts";
import {
  readRegisterProfile,
  type RegisterProfile,
} from "./RegisterProfile.ts";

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

// Some profiles omit F0. These possible results can veto void inference.
const LEGACY_FP_RESULTS = [
  "b0",
  "h0",
  "s0",
  "d0",
  "q0",
  "v0",
  "xmm0",
  "ymm0",
  "zmm0",
  "st0",
];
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

/** AArch64 passes an indirect result buffer separately from argument slots. */
export function indirectResultRegister(
  arch: Pick<ArchModel, "isRegister" | "isLinkRegister">,
) {
  return arch.isRegister("x8") && arch.isLinkRegister("x30") ? "x8" : undefined;
}

type RegisterGroup = ReadonlySet<string>;
// The shared group is the identity. Unknown names have no physical ID.
type RegisterKey = RegisterGroup | string;

interface FunctionRoles {
  readonly registerVarargs?: FunctionConvention["registerVarargs"];
  readonly args: readonly string[];
  readonly declaredArgumentCount: number;
  readonly argumentSlots: ReadonlyMap<RegisterKey, number>;
  readonly results: ReadonlyMap<number, string>;
  readonly floating: ReadonlyMap<number, string>;
  readonly self?: string;
  readonly error?: string;
  readonly aliases: ReadonlyMap<string, RegisterGroup>;
  readonly canonical: ReadonlyMap<string, string>;
}

// Use recorded widths here. registerBitWidth supplies defaults for absent names.
function armFeatures(profile: RegisterProfile, target?: string) {
  const sizes = profile.registerSizes;
  const pc = sizes.get(profile.pcRegs.values().next().value ?? "pc");
  const arm = target
    ? /^(?:arm(?:64)?|aarch64|thumb)(?:\.|$)/i.test(target)
    : undefined;
  const aarch64 = arm !== false && pc !== 32 &&
    (sizes.get("x0") === 64 || arm === true && pc === 64);
  const aarch32 = pc === 32 &&
    (arm ?? (sizes.get("r0") === 32 && sizes.get("cpsr") === 32));
  const scalar = sizes.get("d0") === 64 || sizes.get("s0") === 32;
  return {
    aarch64,
    literalPool: aarch32,
    flagBits: aarch32 && (sizes.get("cpsr") === 32 || profile.flagRegs.size > 0)
      ? 32 as const
      : undefined,
    vfp: (aarch32 || aarch64) && scalar,
  };
}

export class ArchModel {
  private roles: FunctionRoles;
  private views?: Map<string, RegisterGroup>;
  private temporaryRegisters: ReadonlyMap<string, number> = new Map();

  constructor(
    private readonly profile: RegisterProfile = readRegisterProfile(),
    private readonly defaultPreserved?: readonly string[],
    roles?: FunctionRoles,
    readonly arm = armFeatures(profile),
  ) {
    this.roles = roles ?? this.resolveRoles();
  }

  forTarget(name?: string): ArchModel {
    if (!name || !/^[\w.-]+$/.test(name)) return this;
    return new ArchModel(
      this.profile,
      this.defaultPreserved,
      this.roles,
      armFeatures(this.profile, name),
    );
  }

  static fromRadare2(r2?: unknown): ArchModel {
    try {
      const adapter = r2 as {
        createArchModel?: () => ArchModel;
        getRegisterProfile?: () => unknown;
      } | undefined;
      return adapter?.createArchModel?.() ??
        ArchModel.fromRegisterProfile(adapter?.getRegisterProfile?.());
    } catch (_e) {
      return ArchModel.fromRegisterProfile();
    }
  }

  static fromRegisterProfile(profile?: unknown): ArchModel {
    return new ArchModel(readRegisterProfile(profile));
  }

  /** Both sets of facts are immutable. Replacing local roles leaves siblings intact. */
  copy(defaultPreserved?: readonly string[]): ArchModel {
    const model = new ArchModel(
      this.profile,
      defaultPreserved ?? this.defaultPreserved,
      this.roles,
      this.arm,
    );
    model.temporaryRegisters = this.temporaryRegisters;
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
    if (/^(?:[sd]il|bpl|spl|r\d+b)$/i.test(tok)) return 8;
    if (/^(?:[sd]i|bp|r\d+w)$/i.test(tok)) return 16;
    if (/^r\d+d$/i.test(tok)) return 32;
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
    return /^(?:[wxvqdsbh]\d+|r\d+[dwb]?|[re]?(?:ax|bx|cx|dx|si|di|bp|sp)|lr|pc)$/i
      .test(name);
  }

  /** Derive roles from profile defaults, never from a previous function. */
  forFunction(cc?: FunctionConvention | null, dynamic = false): ArchModel {
    return new ArchModel(
      this.profile,
      this.defaultPreserved,
      this.resolveRoles(cc, dynamic),
      this.arm,
    );
  }

  /** Outgoing registers belong to the callee. Even an empty list is
   * authoritative here. Leave the normal scalar slot open to typed FP results. */
  callStorage(
    cc: FunctionConvention,
    dynamic: boolean,
    interrupt: boolean,
  ): IRInstruction["callStorage"] {
    const roles = this.resolveRoles(cc, true);
    const primary = cc.ret ?? cc.rets?.[0];
    return {
      argumentRegisters: roles.args,
      registerVarargs: roles.registerVarargs,
      receiverRegister: roles.self,
      errorRegister: roles.error,
      returnRegisters: cc.rets?.length ? [...cc.rets] : undefined,
      returnRegister:
        dynamic || primary && !this.isPrimaryReturnRegister(primary)
          ? primary
          : undefined,
      ...(interrupt
        ? { preservedRegisters: [], requiresPrototypeForForwarding: true }
        : {}),
    };
  }

  private resolveRoles(
    cc?: FunctionConvention | null,
    exactArguments = false,
  ): FunctionRoles {
    const profile = this.profile;
    const args = [
      ...(cc &&
          (cc.args.length || exactArguments ||
            this.stackArguments(profile.args))
        ? cc.args
        : profile.args),
    ];
    const results = cc?.rets?.length
      ? new Map(cc.rets.map((reg, i) => [i, reg]))
      : new Map(profile.results);
    if (cc?.ret) results.set(0, cc.ret);
    const aliases = new Map<string, RegisterGroup>();
    const canonical = new Map<string, string>();
    // Supply absent width aliases locally. Never merge disjoint profile views.
    const registers = [...args, ...results.values(), cc?.self, cc?.error];
    for (const reg of registers) {
      if (!reg) continue;
      const alt = ArchModel.fallbackAltWidthReg(reg);
      if (
        !alt || profile.aliasGroups.has(alt) && profile.aliasGroups.has(reg)
      ) continue;
      const names = new Set([
        reg,
        alt,
        ...profile.aliasGroups.get(reg) ?? [],
        ...profile.aliasGroups.get(alt) ?? [],
      ]);
      for (const name of names) aliases.set(name, names);
      canonical.set(
        alt,
        profile.canonicalByAlias.get(reg) ?? this.preferredAlias(reg),
      );
    }
    // Resolve each spelling to its first ABI slot once, including a receiver
    // already carried by an ordinary argument register.
    const argumentSlots = new Map<RegisterKey, number>();
    for (const [i, name] of args.entries()) {
      const key = this.group(name, aliases) ?? name;
      if (!argumentSlots.has(key)) argumentSlots.set(key, i);
    }
    if (cc?.self) {
      const key = this.group(cc.self, aliases) ?? cc.self;
      if (!argumentSlots.has(key)) {
        argumentSlots.set(key, args.length);
        args.push(cc.self);
      }
    }
    return {
      args,
      declaredArgumentCount: cc?.args.length ?? 0,
      registerVarargs: cc?.registerVarargs,
      argumentSlots,
      results,
      floating: profile.floating,
      self: cc?.self,
      error: cc?.error,
      aliases,
      canonical,
    };
  }

  /** Compatibility for clients configuring an already constructed model. */
  applyCallingConvention(
    args: string[],
    ret?: string,
    self?: string,
    rets?: readonly string[],
  ): void {
    this.views = undefined;
    this.roles = this.resolveRoles({
      args: args.length ? args : this.getArgumentRegisters(),
      ret,
      self,
      rets: rets && [...rets],
    }, true);
  }

  clearArgumentRegisters(): void {
    this.roles = {
      ...this.roles,
      args: [],
      declaredArgumentCount: 0,
      registerVarargs: undefined,
      argumentSlots: new Map(),
    };
  }

  selfRegisterName(): string | undefined {
    return this.roles.self;
  }
  errorRegisterName(): string | undefined {
    return this.roles.error;
  }

  private group(
    name: string,
    aliases?: ReadonlyMap<string, RegisterGroup>,
  ): RegisterGroup | undefined {
    return (aliases ?? this.roles.aliases).get(name) ??
      this.profile.aliasGroups.get(name);
  }

  canonicalRegister(name: string | undefined): string | undefined {
    if (!name) return undefined;
    return this.roles.canonical.get(name) ??
      this.profile.canonicalByAlias.get(name) ?? this.preferredAlias(name);
  }

  getArgumentRegisters(): string[] {
    return [...this.roles.args];
  }

  /** Exclude profile defaults and any receiver added as a separate role. */
  declaredArgumentRegisters(): string[] {
    return this.roles.args.slice(0, this.roles.declaredArgumentCount);
  }

  getDiagnostics(): string[] {
    return this.profile.known
      ? []
      : ["missing register profile; argument registers disabled"];
  }

  hasArgumentRegisterFacts(): boolean {
    return this.roles.args.length > 0;
  }

  argumentIndex(regName: string): number {
    return this.roles.argumentSlots.get(this.group(regName) ?? regName) ?? -1;
  }

  /** An explicit callee with unknown placement cannot borrow the caller's bank. */
  registerVarargs(call: IRInstruction) {
    return call.callStorage
      ? call.callStorage.registerVarargs
      : this.roles.registerVarargs;
  }

  /** Bytes reserved at SP for a call whose arguments all fit in registers.
   * Without a known home area even a zero-argument call is inconclusive. */
  registerCallReservedBytes(
    call: IRInstruction,
    args: readonly SignatureArgument[],
  ) {
    const layout = this.registerVarargs(call);
    // Older hosts omit the AAPCS64 layout. Direct BL uses independent
    // integer and floating banks and reserves no home area.
    const aapcs = !layout && this.arm.aarch64 && call.mnemonic === "bl";
    if (!layout && !aapcs) return;
    const registers = call.callStorage?.argumentRegisters ??
      this.getArgumentRegisters();
    const seen: string[] = [];
    for (const [i, arg] of args.entries()) {
      const reg = arg.cc;
      if (!reg || this.isStackBase(reg) || this.isProgramCounter(reg)) return;
      if (aapcs) {
        if (!/^[xwds][0-7]$/.test(reg)) return;
        if (
          call.callStorage && /^[xw]/.test(reg) &&
          !this.includesRegister(registers, reg)
        ) return;
      } else if (layout?.sharedPositions) {
        if (
          !this.sameRegister(registers[i], reg) &&
          !this.sameRegister(layout.floating[i], reg)
        ) return;
      } else if (
        !this.includesRegister(registers, reg) &&
        !this.includesRegister(layout?.floating, reg)
      ) return;
      const name = aapcs ? reg.replace(/^w/, "x").replace(/^s/, "d") : reg;
      if (this.includesRegister(seen, name)) return;
      seen.push(name);
    }
    return layout?.stackOffset ?? 0;
  }

  usesStackArguments(): boolean {
    return this.stackArguments(this.roles.args);
  }

  private stackArguments(args: readonly string[]): boolean {
    if (!this.profile.known) return false;
    // An empty A-register bank is not enough to imply a native stack ABI.
    // Register VMs such as Hermes expose parameters through bytecode
    // operations (LoadParam) and may have only a PC role in drpj. Requiring an
    // actual stack pointer retains the intended x86 cdecl classification
    // without enabling native stack-temporary rewriting for VM registers.
    if (args.length === 0) return this.profile.stackRegs.size > 0;
    const firstArg = args[0];
    return /^e[a-z]+$/i.test(firstArg) || this.isM68k() && firstArg === "^-";
  }

  includesRegister(
    registers: readonly string[] | undefined,
    name: string,
  ): boolean {
    return registers?.some((reg) => this.sameRegister(reg, name)) ?? false;
  }

  sameRegister(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    const group = this.group(a);
    if (!group) return ArchModel.fallbackAltWidthReg(a) === b;
    if (group !== this.group(b)) return false;
    // A profile may give two shifted views the same explicit parent.
    const left = this.profile.registerRanges.get(a);
    const right = this.profile.registerRanges.get(b);
    return !left || !right || left.start === right.start;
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
    return ArchModel.isZeroExtendingWrite(written, read, writtenBits, readBits);
  }

  aliasesOf(regName: string): Set<string> {
    const known = this.group(regName);
    if (known) return new Set(known);
    const out = new Set([regName]);
    const alt = ArchModel.fallbackAltWidthReg(regName);
    if (alt) out.add(alt);
    return out;
  }

  /** Native snapshots use canonical keys. Script maps may use any alias
   * or supply several views, in which case retain their insertion order. */
  registerValue<T>(
    values: ReadonlyMap<string, T | null>,
    name: string,
  ): T | undefined {
    if (!name || !values.size) return;
    const alt = ArchModel.fallbackAltWidthReg(name);
    let value = alt && !this.group(alt) ? values.get(alt) : undefined;
    for (const alias of this.group(name) ?? [name]) {
      const other = values.get(alias);
      if (other == null || !this.sameRegister(alias, name)) continue;
      if (value != null) {
        for (const [key, item] of values) {
          if (item != null && this.sameRegister(key, name)) return item;
        }
      }
      value = other;
    }
    return value ?? undefined;
  }

  /** Storage overlap does not imply equivalent views (for example AL/AH). */
  overlappingRegisters(regName: string): Set<string> {
    const overlaps = this.aliasesOf(regName);
    for (const name of this.profile.registerOverlaps.get(regName) ?? []) {
      overlaps.add(name);
    }
    return overlaps;
  }

  /** Share read-only views for profile and convention registers only. */
  registerViews(name: string): RegisterGroup {
    const cached = this.views?.get(name);
    if (cached) return cached;
    const views = this.overlappingRegisters(name);
    if (this.group(name)) (this.views ??= new Map()).set(name, views);
    return views;
  }

  /** A use of any overlapping bits keeps a definition live. */
  isRead(
    name: string,
    reads: Pick<ReadonlySet<string>, "has" | "size">,
  ): boolean {
    if (reads.has(name)) return true;
    if (!reads.size || !this.isRegister(name)) return false;
    for (const view of this.registerViews(name)) {
      if (reads.has(view)) return true;
    }
    return false;
  }

  /** A full overwrite kills a live view even when replaying the source
   * would require extracting a shifted slice. */
  registerWriteCovers(written: string | undefined, read: string): boolean {
    return !!written && (this.registerWriteDefines(written, read) ||
      this.registerBitOffset(read, written) !== undefined);
  }

  /** Bit position of a contained register view, from the native profile. */
  registerBitOffset(view: string, container: string): number | undefined {
    const inner = this.profile.registerRanges.get(view);
    const outer = this.profile.registerRanges.get(container);
    return inner && outer && inner.bank === outer.bank &&
        inner.start >= outer.start && inner.end <= outer.end
      ? inner.start - outer.start
      : undefined;
  }

  /** Replace per-function lifter storage without changing hardware metadata. */
  setTemporaryRegisters(registers: Iterable<readonly [string, number]>): void {
    this.temporaryRegisters = new Map(registers);
  }

  isLifterTemporary(name: string) {
    return this.temporaryRegisters.has(name);
  }

  isRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.temporaryRegisters.has(name)) return true;
    if (this.isStm8Temporary(name)) return true;
    // The lifter's swap temporary (x86 `xchg`) behaves like a scratch GPR.
    if (name === "swap") return true;
    if (this.profile.known) {
      return this.profile.registerSizes.has(name) || !!this.group(name);
    }
    return ArchModel.fallbackIsRegisterName(name);
  }

  isGeneralPurposeRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (!this.isRegister(name)) return false;
    return !this.isStackBase(name) && !this.isProgramCounter(name) &&
      !this.isLinkRegister(name) && !this.isFlagRegister(name);
  }

  /** Default ABI for calls without a more specific preservation contract. */
  isPreservedAcrossCalls(name: string | undefined): boolean {
    return this.isStackBase(name) || this.isCalleeSavedRegister(name);
  }

  isPreservedByCall(inst: IRInstruction, name: string): boolean {
    const preserved = inst.preservedRegisters;
    if (
      !(preserved
        ? preserved.some((reg) => this.sameRegister(reg, name))
        : this.isPreservedAcrossCalls(name))
    ) return false;
    const storage = inst.callStorage;
    return !storage || !this.sameRegister(storage.returnRegister, name) &&
        !this.sameRegister(storage.errorRegister, name) &&
        !storage.returnRegisters?.some((reg) => this.sameRegister(reg, name));
  }

  isCalleeSavedRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.defaultPreserved) {
      return !this.isStackBase(name) &&
        this.defaultPreserved.some((reg) => this.sameRegister(reg, name));
    }
    // Older hosts and synthetic profiles may lack a convention database.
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
    if (arm32 && this.profile.registerSizes.get(canonical) !== 64) {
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
    return this.profile.registerSizes.get(name) ??
      ArchModel.fallbackRegisterSize(name);
  }

  private isStm8Temporary(name: string): boolean {
    return name.startsWith("stm8_") &&
      /^(?:[zncv]|(?:lhs|rhs|result)(?:8|16|32)_[0-9a-f]+)$/.test(
        name.slice(5),
      ) &&
      this.profile.registerSizes.get("a") === 8 &&
      this.profile.registerSizes.get("x") === 16 &&
      this.profile.registerSizes.has("xh") &&
      this.profile.registerSizes.has("cc");
  }

  /** BPF's register roles distinguish it from ARM's numbered registers. */
  isBpf(): boolean {
    return this.profile.known && this.profile.stackRegs.has("r10") &&
      this.profile.results.get(0) === "r0" && this.profile.args[0] === "r1";
  }

  isM68k(): boolean {
    return this.profile.stackRegs.has("a7") &&
      this.programCounterName() === "pc" &&
      this.profile.registerSizes.get("d0") === 32 &&
      this.profile.registerSizes.get("d7") === 32 &&
      this.profile.registerSizes.get("a6") === 32;
  }

  getRegisterSizes(): Map<string, number> {
    return new Map(this.profile.registerSizes);
  }

  /** Register bank supplied by the profile; absent means its kind is unknown. */
  registerBank(name: string): string | undefined {
    return this.profile.registerRanges.get(name)?.bank || undefined;
  }

  /** A vector bank can carry floating bits. Only a typed use selects a lane. */
  isFloatRegister(name: string): boolean {
    const bank = this.registerBank(name);
    if (bank) {
      return bank === "fpu" || bank === "vec128" || bank === "vec256" ||
        bank === "vec512";
    }
    for (const reg of this.roles.floating.values()) {
      if (name === reg) return true;
    }
    return this.roles.registerVarargs?.floating.includes(name) ?? false;
  }

  /** Keep aliases in the coordinate system of the active register profile. */
  stackBaseName(name: string): string | undefined {
    for (const bases of [this.profile.stackRegs, this.profile.baseRegs]) {
      for (const base of bases) if (this.sameRegister(name, base)) return base;
    }
  }

  stackBaseNames(): string[] {
    if (this.profile.stackRegs.size === 0 && this.profile.baseRegs.size === 0) {
      return Array.from(STACK_BASES);
    }
    const out = new Set<string>();
    for (const reg of [...this.profile.stackRegs, ...this.profile.baseRegs]) {
      for (const alias of this.aliasesOf(reg)) out.add(alias);
    }
    return Array.from(out);
  }

  returnRegisterAliases(): string[] {
    const out = new Set<string>();
    for (const reg of this.roles.results.values()) {
      for (const alias of this.aliasesOf(reg)) out.add(alias);
    }
    return Array.from(out);
  }

  /** Ordered ABI result slots (`R0`, `R1`, ...) without width aliases. */
  returnValueRegisters(): string[] {
    const out: string[] = [];
    for (let index = 0;; index++) {
      const register = this.roles.results.get(index);
      if (!register) break;
      out.push(register);
    }
    return out;
  }

  /** Writes to any part of a potential result preclude inferring void. */
  resultRegisterOverlaps(primary: string): Set<string> {
    const out = this.overlappingRegisters(primary);
    for (const reg of this.roles.results.values()) {
      for (const name of this.overlappingRegisters(reg)) out.add(name);
    }
    const fp = this.roles.floating.get(0);
    for (const name of fp ? this.overlappingRegisters(fp) : LEGACY_FP_RESULTS) {
      out.add(name);
    }
    return out;
  }

  /** Aliases of the scalar/first return register (`R0`). */
  primaryReturnRegisterAliases(): string[] {
    const primary = this.primaryReturnRegisterName();
    return primary ? [...this.aliasesOf(primary)] : [];
  }

  primaryReturnRegisterName(): string | undefined {
    return this.roles.results.get(0);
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
      const floating = this.roles.floating.get(0);
      if (floating) {
        const widthAlias = Array.from(this.aliasesOf(floating)).find((alias) =>
          this.registerBitWidth(alias) === floatingBits
        );
        return widthAlias ?? floating;
      }
    }

    return this.primaryReturnRegisterName();
  }

  /** Exact-width spellings that can read a call result stored in `register`. */
  returnStorageAliases(register: string): string[] {
    const floating = this.roles.floating.get(0);
    if (!floating || !this.sameRegister(floating, register)) {
      return Array.from(this.aliasesOf(register));
    }
    const bits = this.registerBitWidth(register);
    return Array.from(this.aliasesOf(register)).filter((alias) =>
      this.registerBitWidth(alias) === bits
    );
  }

  isPrimaryReturnRegister(name: string | undefined): boolean {
    return this.sameRegister(this.primaryReturnRegisterName(), name);
  }

  isReturnRegister(name: string | undefined): boolean {
    if (!name) return false;
    for (const reg of this.roles.results.values()) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isStackBase(name: string | undefined): boolean {
    return this.isStackPointer(name) || this.isFramePointer(name);
  }

  isStackPointer(name: string | undefined): boolean {
    if (!name) return false;
    if (this.profile.stackRegs.size === 0) {
      return ["sp", "rsp", "esp"].includes(name);
    }
    for (const reg of this.profile.stackRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isFramePointer(name: string | undefined): boolean {
    if (!name) return false;
    if (this.profile.baseRegs.size === 0) {
      return ["fp", "x29", "rbp", "ebp", "bp"].includes(name);
    }
    for (const reg of this.profile.baseRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isLinkRegister(name: string | undefined): boolean {
    if (!name) return false;
    if (this.profile.linkRegs.size === 0) {
      return LINK_REGS.has(name) || !this.profile.known && name === "x30";
    }
    for (const reg of this.profile.linkRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  isFlagRegister(name: string | undefined): boolean {
    if (!name) return false;
    return this.profile.flagRegs.has(name) || isFlagReg(name);
  }

  isProgramCounter(name: string | undefined): boolean {
    if (!name) return false;
    if (this.profile.pcRegs.size === 0) return isProgramCounterReg(name);
    for (const reg of this.profile.pcRegs) {
      if (this.sameRegister(reg, name)) return true;
    }
    return false;
  }

  /** Profile name of the program counter ("pc" when no profile). */
  programCounterName(): string {
    const pc = this.profile.pcRegs.values().next().value as string | undefined;
    return pc ?? "pc";
  }

  isZeroRegister(name: string | undefined): boolean {
    if (!name) return false;
    return ZERO_REGS.has(name.toLowerCase()) || this.profile.zeroRegs.has(name);
  }

  /** Size in bytes of one stack argument slot (pointer width of SP). */
  stackSlotSize(): number {
    const sp = this.profile.stackRegs.values().next().value as
      | string
      | undefined;
    return this.pointerSizeForRegister(sp ?? "sp");
  }

  isPrologueOrSpecialRegister(name: string | undefined): boolean {
    if (!name) return false;
    return this.isStackBase(name) || this.isLinkRegister(name) ||
      this.isProgramCounter(name) || this.isReturnRegister(name);
  }

  pointerSizeForRegister(name: string | undefined): number {
    const canonical = this.canonicalRegister(name);
    const known = canonical
      ? this.profile.registerSizes.get(canonical)
      : undefined;
    const bits = known ?? ArchModel.fallbackRegisterSize(name || "");
    return Math.max(1, Math.ceil(bits / 8));
  }

  /** The caller has already established that the two views share storage. */
  static isZeroExtendingWrite(
    written: string,
    read: string,
    writtenBits: number,
    readBits: number,
  ): boolean {
    if (writtenBits !== 32 || readBits !== 64) return false;
    const arm = written.match(/^w(\d+)$/i);
    if (arm && read.toLowerCase() === `x${arm[1]}`) return true;
    const numberedX86 = written.match(/^r(\d+)d$/i);
    if (numberedX86 && read.toLowerCase() === `r${numberedX86[1]}`) {
      return true;
    }
    const narrow = written.toLowerCase();
    return narrow.startsWith("e") &&
      X86_WIDTH_ALIASES.get(narrow) === read.toLowerCase();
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

/** Only discard signed pointer bits with both a known ABI and an explicit
 * address width from the capturing session. Mapping is checked separately. */
export function runtimePointer(
  raw: bigint,
  cpu: string,
  addressBits?: number,
): bigint {
  if (addressBits === undefined) return raw;
  if (
    cpu !== "arm64e" || !Number.isInteger(addressBits) || addressBits < 32 ||
    addressBits > 56
  ) {
    throw Error("unsupported pointer layout");
  }
  return BigInt.asUintN(addressBits, raw);
}
