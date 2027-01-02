import { installsSignalHandler } from "../semantics/SignalHandler.ts";
import { tailPointerReturn } from "../analysis/TailReturn.ts";
import { readFactDocument } from "./FactDocument.ts";
import { entryViews, type ExternalFacts } from "../analysis/ExternalFacts.ts";
import { isAddress, isReadRange } from "./AddressRange.ts";
import { hasInstructionBytes } from "./InstructionBytes.ts";
import {
  ConventionDatabase,
  isDynamicConvention,
} from "./ConventionDatabase.ts";
import { objectiveCMethodEncodings } from "./ObjectiveCMethods.ts";
import {
  type SwiftWitness,
  swiftWitnesses,
  SwiftWitnessIndex,
} from "./SwiftWitnesses.ts";
import {
  decodeUtf8,
  il2cppStringLiteralIndex,
  isIl2CppMetadataSlotName,
} from "../semantics/Il2Cpp.ts";
import {
  inputRegisterPrefix,
  registerInputs,
} from "../analysis/RegisterInputs.ts";
import {
  functionAttributes,
  isVariadicParameter,
  writableAttributes,
} from "../analysis/FunctionAttributes.ts";
import { swiftNameFromMangled } from "../semantics/SwiftMangling.ts";
import { swiftCallableSignature } from "../semantics/SwiftABI.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import { verifyPureLeaf } from "../analysis/CallEffects.ts";
import {
  allocationSignature,
  isAllocationWrapper,
} from "../analysis/AllocationWrapper.ts";
import { type ThunkTarget, transparentThunkTarget } from "../analysis/Thunk.ts";
import {
  goHasAggregate,
  goRegisterLayout,
  goSlots,
  goTypeInfo,
} from "../semantics/GoABI.ts";
import {
  goDebugSection,
  type GoMetadata,
  type GoSignature,
  type GoType,
  parseGoDebugInfo,
} from "../semantics/GoMetadata.ts";
import { CFGNormalizer } from "../analysis/CFGNormalizer.ts";
import { type RegisterRows, registerRows } from "../arch/RegisterProfile.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import {
  type GoFunctionFact,
  goRegisterConvention,
  goReturnsVoid,
  goRuntimePrototype,
  recoverGoControlFlow,
} from "../semantics/Go.ts";
import { MetadataContext } from "./MetadataContext.ts";
import { machOReadOnlyRanges } from "./MachOReadOnly.ts";
import { hardwareFromSvd } from "../semantics/Hardware.ts";
import { encodeBase64 } from "../utils/Base64.ts";
import { parseCTypeShape, typeInfoFromCType } from "../types/CTypeParser.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { solanaLogSignature } from "../semantics/Solana.ts";
// src/r2/Radare2Client.ts
// -----------------------------------------------------------------------------
// Wrapper around r2pipe to provide high-level methods for radare2 analysis
// Commands used:
//  • aaa       – analyze all
//  • aflj      – list functions (JSON)
//  • agfj[+]   – function CFG (JSON)
//  • drpj      – register profile (JSON)
//  • afvj      – function variables/types (JSON)
//  • izj       – strings (JSON)
//  • CCj       – comments (JSON)
// -----------------------------------------------------------------------------

import {
  addStoredStructs,
  namedTypeSizesFrom,
  type StructLayouts,
  structLayoutsFrom,
} from "../types/StructLayout.ts";
import {
  functionTypeLinksFromStore,
  typeAliasesFromStore,
} from "./TypeAliases.ts";
import {
  nativePrototypeGprTypes,
  type NativeSourcePrototype,
  nativeSourcePrototype,
} from "./NativePrototype.ts";
import { R2Pipe } from "../r2pipe.ts";
declare var r2: R2Pipe;
// import * as r2pipe from "../r2pipe.ts";
import { Logger } from "../utils/Logger.ts";
import { rustScalarType, rustSymbolName } from "../semantics/RustTypes.ts";
import {
  type AnalysisOptions,
  analysisOptions,
  GlobalConfig,
} from "../utils/Config.ts";
import {
  isJNIExportName,
  jniNativeMethodPrototype,
  jniPrototype,
  normalizeJNIName,
} from "../semantics/JNI.ts";
import { parseJavaMethodDescriptor } from "../semantics/JavaTypes.ts";
import {
  csharpMethodSignatureFromComment,
  csharpTakesOneGeneralRegister,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";
import { streamMemberOwner } from "../semantics/CPlusPlusStreams.ts";
import {
  CPlusPlusClassFact,
  CPlusPlusFunctionFact,
  parseCPlusPlusSignature,
} from "../semantics/CPlusPlusTypes.ts";
import {
  type AnalysisHint,
  type AnalyzedBlockInfo,
  type AnalyzedFunctionInfo,
  type AnalyzedSignature,
  type DartField,
  type DartMethod,
  type DisassemblyLine,
  type EsilFunctionAccess,
  ExceptionHandlerInfo,
  type ExportedFunctionSignature,
  type FlagInfo,
  FunctionCFG,
  type FunctionConvention,
  FunctionInfo,
  FunctionVariableInfo,
  type GlobalVariableInfo,
  InstructionInfo,
  JNINativeMethodFact,
  type LoaderString,
  type ObjectiveCMethod,
  Radare2Interface,
  type SignatureArgument,
  type SyscallConvention,
  type SyscallInfo,
  type VariableAccess,
} from "./RadareInterface.ts";

/** A resolved Dart AOT ObjectPool slot (see resolveDartPoolRef). */
export interface DartPoolRef {
  kind: string;
  name: string;
  cid?: number;
}

// Only fixed metadata-table reads are memoized at the transport boundary.
// CFG/instruction/byte reads remain live, and unknown raw commands invalidate.
const METADATA_JSON = new Set([
  "ij",
  "ilj",
  "iSj",
  "iSSj",
  "irj",
  "iwj",
  "tj",
  "tfj",
  "tsj",
  "tej",
  "CCj",
  "icj",
  "aclj",
]);
// icj lists the classes of the loaded binary (analysis-made ones come from
// aclj): parsing it for every function cost seconds on a large dex
const BINARY_METADATA_JSON = new Set([
  "ij",
  "ilj",
  "iSj",
  "iSSj",
  "irj",
  "iwj",
  "icj",
]);

let session: MetadataContext | undefined;

/**
 * The context of the r2 session this script runs in: a client made without
 * one starts a new invocation on it, so only the loader tables of an
 * unchanged binary carry over from the previous pdq call.
 */
function sessionContext(): MetadataContext {
  session ??= new MetadataContext(r2);
  session.beginInvocation();
  return session;
}

/** A class fact that can be edited without touching the one it came from. */
function copyClassFact(fact: CPlusPlusClassFact): CPlusPlusClassFact {
  return {
    ...fact,
    fields: fact.fields.map((field) => ({ ...field })),
    methods: fact.methods.map((method) => ({ ...method })),
    bases: fact.bases.map((base) => ({ ...base })),
    vtables: fact.vtables.map((table) => ({ ...table })),
  };
}

/**
 * radare2 has used both addr/comment and offset/name spellings for the
 * comment JSON commands. Normalize the transport shape at the client boundary.
 */
function commentRows(result: unknown): { addr: number; comment: string }[] {
  if (!Array.isArray(result)) return [];
  return result.flatMap((entry: any) => {
    const addr = Number(entry?.addr ?? entry?.offset);
    const comment = entry?.comment ?? entry?.name;
    return Number.isFinite(addr) && typeof comment === "string"
      ? [{ addr, comment }]
      : [];
  });
}

/** The `str.*` symbol r2 derives from a string's text. */
export function stringSymbolFor(value: string): string {
  const escaped = value
    .replace(/\n/g, "_n")
    .replace(/\r/g, "_r")
    .replace(/\t/g, "_t");
  return "str." + escaped.replace(/[^A-Za-z0-9]/g, "_");
}

/** Preserve the selector separator lost when r2 sanitizes flag names. */
function objcSelectorFlag(flag: FlagInfo) {
  return /^sym\._?objc_msgSend_/.test(flag.name) &&
      /^_?objc_msgSend\$/.test(flag.realname ?? "")
    ? "sym." + flag.realname
    : undefined;
}

/** Some adapters return several flags. An exact import takes precedence. */
function selectFlag(raw: unknown, addr: number): FlagInfo | null {
  let exact: FlagInfo | undefined, nearest: FlagInfo | undefined;
  for (const flag of Array.isArray(raw) ? raw : [raw]) {
    if (
      typeof flag?.name !== "string" || !flag.name ||
      flag.addr !== undefined && !isAddress(flag.addr) ||
      flag.size !== undefined && !isAddress(flag.size) ||
      flag.realname !== undefined && typeof flag.realname !== "string"
    ) continue;
    if (flag.addr !== undefined && flag.addr !== addr) {
      if (flag.addr < addr && (!nearest || flag.addr > nearest.addr!)) {
        nearest = flag;
      }
      continue;
    }
    if (flag.name.startsWith("sym.imp.") || objcSelectorFlag(flag)) return flag;
    exact ??= flag;
  }
  return exact ?? nearest ?? null;
}

/** The fields used from isj and isj. Some plugin headers omit the address. */
export interface LoaderSymbol {
  vaddr?: number;
  size?: number;
  name?: string;
  flagname?: string;
  realname?: string;
  rawname?: string;
  demname?: string;
  classname?: string;
  flags?: unknown;
  cc_arg_count?: unknown;
  ret_count?: unknown;
}

export type AddressedSymbol = LoaderSymbol & { vaddr: number };

function symbolRows(rows: unknown): AddressedSymbol[] | null {
  return Array.isArray(rows)
    ? rows.filter((s): s is AddressedSymbol =>
      isLoaderSymbol(s) && s.vaddr !== undefined
    )
    : null;
}

function isLoaderSymbol(row: unknown): row is LoaderSymbol {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  if (
    "vaddr" in row && (typeof row.vaddr !== "number" || !isAddress(row.vaddr))
  ) return false;
  if ("size" in row && (typeof row.size !== "number" || !isAddress(row.size))) {
    return false;
  }
  return (!("name" in row) || typeof row.name === "string") &&
    (!("flagname" in row) || typeof row.flagname === "string") &&
    (!("realname" in row) || typeof row.realname === "string") &&
    (!("rawname" in row) || typeof row.rawname === "string") &&
    (!("demname" in row) || typeof row.demname === "string") &&
    (!("classname" in row) || typeof row.classname === "string");
}

/** Symbols that may name a C++ function: classed or with a C++ mangling. */
function isCPlusPlusSymbol(symbol: LoaderSymbol): boolean {
  const raw = symbol.rawname || symbol.name || "";
  // Swift symbols carry a class too, but their demangled names only look
  // like C++ signatures
  if (isSwiftMangled(raw)) return false;
  // a symbol with a class needs no name test: on a dex every symbol has
  // one, and cleaning 200k names first cost 1.7 s on the first call
  if (symbol.classname) return true;
  const name = raw.replace(/^(?:sym\.imp\.|sym\.|imp\.)/, "");
  return /^_+Z/.test(name) || name.startsWith("?");
}

/** Reject malformed argument lists as a whole. Dropping a bad slot would
 * shift the following parameters or turn missing evidence into zero arity. */
function isSignature(value: unknown): value is AnalyzedSignature {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const args = "args" in value ? value.args : undefined;
  if (
    args !== undefined && (!Array.isArray(args) ||
      !args.every((arg: unknown) =>
        arg && typeof arg === "object" && !Array.isArray(arg) &&
        (!("name" in arg) || typeof arg.name === "string") &&
        (!("cc" in arg) || typeof arg.cc === "string")
      ))
  ) return false;
  return (!("return" in value) || value.return == null ||
    typeof value.return === "string") &&
    (!("ret" in value) || value.ret == null || typeof value.ret === "string") &&
    (!("returnType" in value) || typeof value.returnType === "string") &&
    (!("name" in value) || typeof value.name === "string") &&
    (!("ret_reg" in value) || typeof value.ret_reg === "string") &&
    (!("noreturn" in value) || typeof value.noreturn === "boolean") &&
    (!("argc" in value) || typeof value.argc === "number");
}

function callableSignature(value: unknown): AnalyzedSignature | null {
  if (!isSignature(value)) return null;
  return { ...value, return: value.return ?? value.ret };
}

/** A Swift mangled symbol name (`$s`, `$S` or the older `_T0` prefix). */
function isSwiftMangled(raw: string): boolean {
  const name = raw.replace(/^(?:sym\.imp\.|sym\.|imp\.)/, "");
  return /^_?(?:\$s|\$S|_T0)/.test(name);
}

function sameCType(left: unknown, right: string): boolean {
  const normalize = (type: string) =>
    type.trim().replace(/\s+/g, " ").replace(/\s*\*\s*/g, "*");
  return typeof left === "string" && normalize(left) === normalize(right);
}

function matchesExport(
  current: AnalyzedSignature | null | undefined,
  signature: ExportedFunctionSignature,
) {
  return current?.name === signature.name &&
    sameCType(current.ret, signature.ret) &&
    Array.isArray(current.args) &&
    current.args.length === signature.args.length &&
    current.args.every((arg, index: number) =>
      arg?.name === signature.args[index].name &&
      (isVariadicParameter(arg) &&
          isVariadicParameter(signature.args[index]) ||
        sameCType(arg?.type, signature.args[index].type))
    );
}

// JNI and IL2CPP scalar signatures share AAPCS64's independent banks.
// The caller must stop assigning slots at an unknown aggregate.
function managedRegisters(regs: string[], jni = false) {
  const arm = regs[0]?.toLowerCase() === "x0";
  let gp = 0, fp = 0;
  const bank = (type: string) => {
    if (!arm) return;
    const t = type.trim();
    if (t === (jni ? "jfloat" : "float")) return "s";
    if (t === (jni ? "jdouble" : "double")) return "d";
  };
  return {
    result(type: string) {
      const prefix = bank(type);
      return prefix && prefix + "0";
    },
    argument(type: string, scalar = true) {
      const prefix = bank(type);
      if (prefix) return fp < 8 ? prefix + fp++ : undefined;
      return scalar ? regs[gp++] : undefined;
    },
  };
}

export class Radare2Client implements Radare2Interface {
  private log = new Logger("r2");
  private get cache() {
    return this.context.cache;
  }

  /**
   * Read a radare2 variable/value using the `%` command, e.g. `%ENVNAME`.
   * Returns the trimmed string or undefined if unavailable.
   */
  getVar(name: string): string | undefined {
    try {
      const out = this.query("%" + String(name));
      const s = (out || "").trim();
      return s.length ? s : undefined;
    } catch (_e) {
      return undefined;
    }
  }

  constructor(public readonly context = sessionContext()) {}

  /** Explicitly notify shared clients after edits made through the raw host API. */
  invalidateMetadata(): void {
    this.context.invalidate();
  }

  /** Each public engine invocation refreshes metadata until revisions are available. */
  beginInvocation(options = analysisOptions()): void {
    this.settings = options;
    this.context.beginInvocation();
    this.hardwareModel = undefined;
    this.externalFacts = undefined;
  }

  private externalFacts?: ExternalFacts;
  private settings?: Pick<
    AnalysisOptions,
    "facts" | "svd" | "tryCatch" | "language"
  >;
  private hardwareModel?: {
    path: string;
    registers: Map<number, import("../semantics/Hardware.ts").HardwareRegister>;
  };

  getHardwareRegisterAt(
    addr: number,
    bits: number,
  ): import("../semantics/Hardware.ts").HardwareRegister | undefined {
    const path = this.settings
      ? this.settings.svd
      : GlobalConfig.getString("hardware.svd");
    if (!path) return undefined;
    if (this.hardwareModel?.path !== path) {
      this.hardwareModel = {
        path,
        registers: hardwareFromSvd(this.readTextFile(path)),
      };
    }
    const register = this.hardwareModel.registers.get(addr);
    return register?.bits === bits ? register : undefined;
  }

  /** Read a local text resource without interpreting its path as a command. */
  readTextFile(path: string): string {
    return this.context.pipe.fload(path);
  }

  /** Run full analysis (`aaa`), skipped when functions already exist. */
  analyzeAll(): void {
    // Re-running aaa on an analyzed session wastes seconds and can churn
    // flag names; the function count says whether analysis happened.
    const fnCount = Number(this.query("aflc").trim());
    if (Number.isFinite(fnCount) && fnCount > 0) {
      this.log.debug(
        `Analysis already present (${fnCount} functions); skipping aaa`,
      );
      return;
    }
    this.log.info("Running analysis: aaa");
    // Jump-table recovery must populate switchop in agfj/afbj; a user rc
    // file may have turned it off, and SwitchRecoveryPass's arch-specific
    // fallback only exists for when this analysis fails.
    this.cmd("e anal.jmptbl=true");
    // Prefer the real (library/tool) demangler over r2's abbreviated
    // internal one so Swift/C++ names come back complete instead of
    // truncated (SwiftUI.App..main_...FZ_).
    this.cmd("e bin.demangle.trylib=true");
    this.cmd("aaa");
  }

  /** List all functions via `aflj` (JSON). */
  getFunctions(): FunctionInfo[] {
    this.log.info("Fetching functions: aflj");
    const list: AnalyzedFunctionInfo[] =
      this.context.pipe.analysis?.functions() ??
        this.cmdJson("aflj") ?? [];
    for (const row of list) {
      if (isAddress(row.addr) && !this.cache.functionInfo.has(row.addr)) {
        this.cache.functionInfo.set(row.addr, [row]);
      }
    }
    return list.map((f) => this.functionInfo(f));
  }

  private receipt(addr: number) {
    const records = this.cache.binary.exported;
    if (!records.has(addr)) records.set(addr, {});
    return records.get(addr)!;
  }

  private functionInfo(f: AnalyzedFunctionInfo): FunctionInfo {
    return {
      ...(this.cache.binary.exported.get(f.addr)?.name === f.name
        ? { reflowInferredName: true }
        : {}),
      name: f.name,
      addr: f.addr,
      size: f.size,
      callconv: f.callconv || f.callconv_name || f.calltype || "unknown",
      attributes: functionAttributes(f.attrs, f.origin, f.module, f.object),
    };
  }

  private functionInfoAt(addr: number): AnalyzedFunctionInfo[] {
    if (!isAddress(addr)) return [];
    const cache = this.cache.functionInfo;
    if (!cache.has(addr)) {
      const rows = this.context.pipe.analysis?.functions(addr) ??
        this.cmdJson(`afij @ 0x${addr.toString(16)}`);
      cache.set(addr, Array.isArray(rows) ? rows : []);
    }
    return cache.get(addr)!;
  }

  getFunctionAt(addr: number): FunctionInfo | undefined {
    if (!Number.isSafeInteger(addr) || addr < 0) return undefined;
    const rows = this.functionInfoAt(addr).filter((f) =>
      Number.isSafeInteger(f?.addr) && f.addr >= 0 && typeof f.name === "string"
    );
    // afij checks actual block membership, including discontiguous functions.
    const row = rows.find((f) => f.addr === addr) ?? rows[0];
    return row ? this.functionInfo(row) : undefined;
  }

  variadicOnStack(): boolean | undefined {
    const bin = this.cmdJson("ij")?.bin;
    if (bin?.arch !== "arm" || Number(bin.bits) !== 64 || !bin.os) return;
    if (/^(darwin|macos|ios)$/.test(bin.os)) return true;
    if (bin.os === "linux" || bin.os === "android") return false;
  }

  getFunctionSummary(addr: number): FunctionSummary | undefined {
    if (!isAddress(addr)) return;
    const cache = this.cache.functionSummaries;
    if (cache.has(addr)) return cache.get(addr);
    const info = this.getFunctionAt(addr);
    let summary: FunctionSummary | undefined =
      info?.addr === addr && info.attributes
        ? {
          address: addr,
          name: info.name,
          attributes: info.attributes,
          preservedRegisters: this.conventions().preservationOverride(
            info.callconv,
          ),
          doesNotReturn: info.attributes.noreturn,
          variadic: info.attributes.variadic,
        }
        : undefined;
    cache.set(addr, summary);
    // A caller can be analyzed before its import stub. The type database
    // can still establish noreturn even if the stub has no propagated N.
    if (
      summary && !summary.doesNotReturn && summary.name.startsWith("sym.imp.")
    ) {
      const signature = this.rawFunctionSignature(addr);
      summary.doesNotReturn = signature?.name === summary.name &&
        signature.noreturn === true;
    }
    if (
      info && summary && info.name.startsWith("fcn.") && info.size > 0 &&
      info.size <= 96 && this.cache.tailReturnProbes < 24 &&
      !isDynamicConvention(info.callconv)
    ) {
      this.cache.tailReturnProbes++;
      try {
        const ret = tailPointerReturn(
          info,
          (addr, count) => this.getOpsAt(addr, count),
          (addr) => this.getFunctionAt(addr) ?? undefined,
          (fn) => {
            if (fn.name.startsWith("sym.imp.")) {
              const type = this.lookupFunctionTypeByName(fn.name);
              return type?.ret ?? type?.return ?? type?.returnType ?? undefined;
            }
            const signature = this.addressLinkedFunctionType(fn.addr) ??
              this.rawFunctionSignature(fn.addr);
            return signature?.ret ?? signature?.return ??
              signature?.returnType ?? undefined;
          },
        );
        if (ret) summary.tailPointerReturn = ret;
      } catch (error) {
        this.log.debug("Cannot check tail return: " + error);
      }
    }
    // Bound optional body probes per invocation; failed proofs are cached too.
    if (
      this.cache.allocationProbes < 32 &&
      (!info || summary && info.size > 0 && info.size <= 128 &&
          !summary.variadic && !summary.doesNotReturn &&
          !summary.attributes.library && !summary.attributes.interrupt &&
          info.name.startsWith("sym."))
    ) {
      this.cache.allocationProbes++;
      try {
        const name = info?.name ?? this.getNameAt(addr);
        if (
          name && /^sym\.(?!imp\.)/.test(name) &&
          isAllocationWrapper(this, this.registerModel(), addr, info?.size) &&
          !this.addressLinkedFunctionType(addr) &&
          !this.lookupFunctionTypeByName(name)
        ) {
          summary ??= {
            address: addr,
            name,
            attributes: functionAttributes(),
            variadic: false,
            doesNotReturn: false,
          };
          summary.allocationWrapper = true;
          cache.set(addr, summary);
        }
      } catch (error) {
        this.log.debug("Cannot check allocation wrapper: " + error);
      }
    }
    const a = summary?.attributes;
    if (
      a?.pure && !a.noreturn && !a.recursive && !a.interrupt &&
      !a.thunk && !a.library && !a.variadic &&
      info!.size > 0 && info!.size <= 128 &&
      !isDynamicConvention(info!.callconv) && this.cache.pureEffectProbes < 32
    ) {
      this.cache.pureEffectProbes++;
      try {
        const cc = this.getCallConventionRegs(addr);
        if (cc) {
          summary!.effects = verifyPureLeaf(
            this.getFunctionCFG(addr),
            this.createArchModel(undefined, info!.callconv),
            cc,
          );
        }
      } catch (error) {
        this.log.debug(
          `Cannot verify pure leaf 0x${addr.toString(16)}: ${error}`,
        );
      }
    }
    // The installed snapshot breaks direct and mutual thunk cycles. Only a
    // fully resolved target can propagate semantic facts back to the wrapper.
    if (
      summary?.attributes.thunk && !summary.attributes.interrupt
    ) {
      summary.forwardTarget = this.resolveThunkTarget(addr, new Set());
      for (const hop of summary.forwardTarget?.chain ?? []) {
        const flags = this.getFunctionAt(hop)?.attributes;
        summary.doesNotReturn ||= flags?.noreturn === true;
        summary.variadic ||= flags?.variadic === true;
      }
      const target = summary.forwardTarget?.address;
      const callee = target !== undefined
        ? this.getFunctionSummary(target)
        : undefined;
      if (callee) {
        summary.doesNotReturn ||= callee.doesNotReturn;
        summary.variadic ||= callee.variadic;
        summary.variadicOnStack = callee.variadicOnStack;
      }
      if (summary.forwardTarget && target === undefined) {
        const prototype = this.getFunctionType(summary.forwardTarget.name);
        summary.doesNotReturn ||= prototype?.noreturn === true;
        summary.variadic ||= Array.isArray(prototype?.args) &&
          prototype.args.some(isVariadicParameter);
      }
    }
    if (summary?.variadic) summary.variadicOnStack ??= this.variadicOnStack();
    return summary;
  }

  private registerModel(
    profile: unknown = this.getRegisterProfile(),
  ): ArchModel {
    const cache = this.cache.binary;
    const cached = cache.registerModel;
    if (cached && cached.profile === profile) return cached.model;
    const model = ArchModel.fromRegisterProfile(profile);
    cache.registerModel = { profile, model };
    return model;
  }

  /** Function-local overrides start from the session's current register profile. */
  createArchModel(
    profile: unknown = this.getRegisterProfile(),
    convention?: string,
  ): ArchModel {
    return this.registerModel(profile).copy(
      this.conventions().preservedRegisters(convention),
    );
  }

  private conventions(): ConventionDatabase {
    if (this.cache.conventions) return this.cache.conventions;
    let text = "";
    try {
      text = this.query("tcck");
    } catch (error) {
      this.log.debug("Calling convention database unavailable: " + error);
    }
    return this.cache.conventions = new ConventionDatabase(text);
  }

  private resolveThunkTarget(
    addr: number,
    active: Set<number>,
  ): ThunkTarget | undefined {
    if (active.has(addr) || active.size >= 16) return;
    const cache = this.cache.thunkTargets;
    if (cache.has(addr)) return cache.get(addr);
    cache.set(addr, undefined);
    const info = this.getFunctionAt(addr);
    if (
      info?.addr !== addr || !info.attributes?.thunk ||
      info.attributes.interrupt
    ) return;
    active.add(addr);
    try {
      const target = transparentThunkTarget(
        this.getFunctionCFG(addr),
        this.createArchModel(undefined, info.callconv),
        this.getCallConventionRegs(addr),
      );
      if (!target) return;
      if ("slot" in target) {
        const reloc = this.getRelocNameAt(target.slot);
        if (!reloc) return;
        const name = reloc.replace(/^reloc\./, "");
        const resolved = {
          name: this.demangleName(name) ?? swiftNameFromMangled(name) ?? name,
          slot: target.slot,
          chain: [addr],
        };
        cache.set(addr, resolved);
        return resolved;
      }
      if (active.has(target.address)) return;
      const next = this.getFunctionAt(target.address);
      if (next?.addr === target.address && info.callconv !== next.callconv) {
        const from = this.getCallConventionRegs(addr),
          to = this.getCallConventionRegs(target.address);
        if (
          !from || !to || from.args.join(",") !== to.args.join(",") ||
          from.ret !== to.ret || from.self !== to.self
        ) return;
      }
      if (next?.addr === target.address && next.attributes?.thunk) {
        const resolved = this.resolveThunkTarget(target.address, active);
        const chain = resolved
          ? { ...resolved, chain: [addr, ...resolved.chain] }
          : undefined;
        cache.set(addr, chain);
        return chain;
      }
      const name = next?.addr === target.address
        ? next.name
        : this.getNameAt(target.address);
      const resolved = name
        ? { address: target.address, name, chain: [addr] }
        : undefined;
      cache.set(addr, resolved);
      return resolved;
    } catch (error) {
      this.log.debug(`Cannot resolve thunk 0x${addr.toString(16)}: ${error}`);
      return;
    } finally {
      active.delete(addr);
    }
  }

  getIncomingDirectCallsAt(addr: number, requireAll = false): number[] {
    if (!isAddress(addr)) return [];
    const refs = this.cmdJson(`axtj @ 0x${addr.toString(16)}`);
    if (!Array.isArray(refs)) return [];
    if (requireAll && refs.length > 32) return [];
    const calls = new Set<number>();
    for (const ref of refs) {
      const source = ref?.from ?? ref?.addr;
      if (ref?.type !== "CALL" || !isAddress(source) || calls.has(source)) {
        continue;
      }
      const op = this.getOpsAt(source, 1)[0];
      if (
        (op?.addr ?? op?.offset) === source &&
        ["call", "ccall"].includes(op.type ?? "") && op.jump === addr
      ) calls.add(source);
    }
    return requireAll && calls.size !== refs.length ? [] : [...calls];
  }

  private rawFunctionSignature(
    addr: number,
  ): AnalyzedSignature | null | undefined {
    if (!isAddress(addr)) return null;
    const cache = this.cache.rawSignatures;
    if (!cache.has(addr)) {
      cache.set(addr, this.cmdJson(`afsj @ 0x${addr.toString(16)}`));
    }
    return cache.get(addr);
  }

  private updateMetadata(
    command: string,
    changedPrototypes?: readonly string[],
  ): void {
    let completed = false;
    try {
      this.query(command);
      completed = true;
    } finally {
      this.context.invalidateAnalysis(
        completed ? changedPrototypes : undefined,
      );
    }
  }

  /** radare2 can choose a different name, for example for a register spelling. */
  private notePrototypeOwner(
    addr: number,
    owner: FunctionInfo | undefined,
  ): void {
    if (!this.cache.functionTypeMap) return;
    if (owner?.addr === addr) this.cache.staleFunctionTypes.add(owner.name);
    else this.context.invalidateAnalysis();
  }

  setFunctionName(addr: number, name: string): string {
    const current = this.getFunctionAt(addr);
    if (current?.addr === addr && current.name === name) return name;
    const base = name;
    for (let suffix = 0;; suffix++) {
      const rows = this.cmdJson(`afij ${name}`);
      const owner = Array.isArray(rows)
        ? rows.find((row: any) => row?.name === name)
        : undefined;
      if (
        !owner || owner.addr === addr
      ) break;
      name = `${base}_${addr.toString(16)}${suffix ? `_${suffix}` : ""}`;
    }
    if (current?.addr === addr && current.name === name) return name;
    const changed = current?.addr === addr && /^[A-Za-z_]\w*$/.test(name)
      ? [current.name, name]
      : undefined;
    this.receipt(addr).name = name;
    this.updateMetadata(`afn ${name} 0x${addr.toString(16)}`, changed);
    if (changed) this.notePrototypeOwner(addr, this.getFunctionAt(addr));
    return name;
  }

  setFunctionSignature(
    addr: number,
    signature: ExportedFunctionSignature,
  ): void {
    const current = this.rawFunctionSignature(addr);
    if (matchesExport(current, signature)) return;
    const original = this.getFunctionAt(addr);
    // Exported signatures use simple C types. More general declarations can
    // contain additional definitions, so they require a fresh index.
    const changed = original?.addr === addr &&
        /^[A-Za-z_]\w*$/.test(signature.name) &&
        /^[\w *]+$/.test(signature.ret) &&
        signature.args.every((arg) =>
          arg.name === "..." ||
          /^[A-Za-z_]\w*$/.test(arg.name) && /^[\w *]+$/.test(arg.type)
        )
      ? [original.name, signature.name]
      : undefined;
    const args = signature.args.map((arg) =>
      arg.name === "..." ? "..." : `${arg.type} ${arg.name}`
    ).join(
      ", ",
    );
    this.receipt(addr).signature = {
      ...signature,
      args: signature.args.map((a) => ({ ...a })),
    };
    this.updateMetadata(
      `afs ${signature.ret} ${signature.name}(${args}) @ 0x${
        addr.toString(16)
      }`,
      changed,
    );
    const updated = this.getFunctionAt(addr);
    if (changed) this.notePrototypeOwner(addr, updated);
    const updatedPrototype = changed && updated?.addr === addr
      ? [updated.name]
      : undefined;
    if (
      original?.callconv && original.callconv !== "unknown" &&
      original.callconv !== updated?.callconv &&
      /^[A-Za-z0-9_:.!+*,\[\]-]+$/.test(original.callconv)
    ) {
      this.updateMetadata(
        `afc ${original.callconv} @ 0x${addr.toString(16)}`,
        updatedPrototype,
      );
    }
    if (
      original?.attributes &&
      writableAttributes(original.attributes.raw) !==
        writableAttributes(updated?.attributes?.raw ?? "")
    ) {
      this.updateMetadata(
        `afia= ${writableAttributes(original.attributes.raw)} @ 0x${
          addr.toString(16)
        }`,
        updatedPrototype,
      );
    }
  }

  setFunctionVariableType(addr: number, name: string, type: string): void {
    const current = this.getFunctionVars(addr).find((variable) =>
      variable?.name === name
    );
    if (!current || sameCType(current.type, type)) return;
    const owner = this.getFunctionAt(addr);
    const changed = owner?.addr === addr && /^[A-Za-z_]\w*$/.test(name) &&
        /^[\w *]+$/.test(type)
      ? [owner.name]
      : undefined;
    (this.receipt(addr).locals ??= new Map()).set(name, type);
    this.updateMetadata(
      `afvt ${name} ${type} @ 0x${addr.toString(16)}`,
      changed,
    );
  }

  setComment(addr: number, text: string): void {
    // CCu itself preserves an existing comment containing the supplied text.
    if (this.getCommentAt(addr)?.includes(text)) return;
    this.updateMetadata(
      `CCu base64:${encodeBase64(text)} @ 0x${addr.toString(16)}`,
      [],
    );
  }

  /** Imported protocol requirements survive stripping in Swift metadata. */
  getSwiftWitnesses(addr: number): readonly SwiftWitness[] {
    if (!isAddress(addr)) return [];
    return this.swiftWitnessIndex().get(addr) ?? [];
  }

  getSwiftProtocolSlots(addr: number) {
    if (!isAddress(addr)) return [];
    return this.swiftWitnessIndex().slots.get(addr) ?? [];
  }

  private swiftWitnessIndex(): SwiftWitnessIndex {
    if (!this.cache.swiftWitnesses) {
      this.cache.swiftWitnesses = new SwiftWitnessIndex();
      const sections = this.cmdJson("iSj");
      // Every new invocation must observe byte edits. Compare the bounded
      // ranges before reusing a decoded index from the same loader snapshot.
      const binary = this.cache.binary;
      const prior = binary.swiftWitnessSnapshot;
      if (
        prior &&
        [...prior.ranges].every(([at, hex]) =>
          this.readHex(at, hex.length / 2) === hex
        )
      ) {
        this.cache.swiftWitnesses = prior.entries;
      } else if (Array.isArray(sections)) {
        const ranges = new Map<number, string>();
        const entries = swiftWitnesses(
          sections,
          () => {
            const classes = this.cmdJson("icj");
            return Array.isArray(classes) ? classes : [];
          },
          (at, size) => {
            const hex = this.readHex(at, size);
            if (hex.length !== size * 2 || !/^[0-9a-f]+$/i.test(hex)) return;
            ranges.set(at, hex);
            const bytes = new Uint8Array(size);
            for (let i = 0; i < size; i++) {
              bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
            }
            return bytes;
          },
          (slot) => this.getRelocNameAt(slot),
          (slot) => binary.rebaseTargets?.get(slot),
        );
        this.cache.swiftWitnesses = entries;
        binary.swiftWitnessSnapshot = entries.size || entries.slots.size
          ? { ranges, entries }
          : undefined;
      }
    }
    return this.cache.swiftWitnesses;
  }

  /**
   * Raw (mangled) symbol name at an address. r2's flag/function names are
   * demangled and flag-sanitized (`sym.main.isPassword_...SbSSF_`), losing the
   * type tokens; `isj` preserves the original `_$s...` mangling needed to
   * recover Swift types. Cached as a vaddr->name map over Swift symbols.
   */
  getMangledName(addr: number): string | undefined {
    return this.getMangledNames(addr)[0];
  }

  getMangledNames(addr: number): readonly string[] {
    const cache = this.cache.binary;
    if (!cache.mangledMap) {
      const map = new Map<number, string | string[]>();
      for (const { name, vaddr } of this.loaderSymbols()) {
        if (!name) continue;
        // Imported Swift symbols are listed as `imp.$s...` at the stub.
        const raw = name.startsWith("imp.") ? name.slice(4) : name;
        if (!raw.startsWith("$s") && !raw.startsWith("_$s")) continue;
        const old = map.get(vaddr);
        if (!old) map.set(vaddr, raw);
        else if (typeof old === "string") {
          if (raw !== old) map.set(vaddr, [old, raw]);
        } else if (!old.includes(raw)) old.push(raw);
      }
      cache.mangledMap = map;
    }
    const names = cache.mangledMap.get(addr);
    return typeof names === "string" ? [names] : names ?? [];
  }

  // The Cortex-M reset vector is a hardware entry with no C caller.
  // Thumb ELF alone is insufficient: require an aligned initial stack,
  // the exact ELF entry and executable NMI and HardFault vectors.
  isArmResetEntry(addr: number): boolean {
    if (!isAddress(addr) || addr % 2 !== 0) return false;
    const bin = this.cmdJson("ij")?.bin;
    if (
      bin?.arch !== "arm" || bin.bits !== 16 || bin.bintype !== "elf" ||
      bin.endian !== "little" || !isAddress(bin.baddr)
    ) return false;
    const entries = this.cmdJson("iej");
    if (
      !Array.isArray(entries) ||
      !entries.some((e) => e?.type === "program" && e.vaddr === addr)
    ) return false;
    const vectors = this.readPointerTable(bin.baddr, 4, 4);
    if (
      vectors.length !== 4 || vectors[1].value !== addr + 1 ||
      !vectors[0].value || vectors[0].value % 4 !== 0
    ) return false;
    const sections = this.cmdJson("iSj");
    if (!Array.isArray(sections)) return false;
    const code = (at: number) =>
      sections.some((s) =>
        s?.perm?.includes("x") && isAddress(s.vaddr) &&
        Number.isSafeInteger(s.size) && at >= s.vaddr && at - s.vaddr < s.size
      );
    return !code(vectors[0].value) &&
      vectors.slice(1).every(({ value }) => value % 2 === 1 && code(value - 1));
  }

  getArchitecture(): string {
    return this.query("e asm.arch").trim();
  }

  /** Loader-reported source language (`ij` bin.lang), cached. */
  getBinLang(): string {
    if (this.cache.binLang === undefined) {
      this.cache.binLang = String(this.cmdJson("ij")?.bin?.lang || "");
    }
    return this.cache.binLang;
  }

  getAmigaGlobals(): ReadonlyMap<number, string> | undefined {
    if (this.cache.amigaGlobals) return this.cache.amigaGlobals;
    const bin = this.cmdJson("ij")?.bin;
    if (bin?.arch !== "m68k" || bin.bintype !== "hunk") return;
    // fdj often returns global.0x... even when workbench.r2.js has put
    // a more specific name at exactly the same address.
    const globals = new Map<number, string>();
    const flags = this.cmdJson("fj");
    for (const flag of Array.isArray(flags) ? flags : []) {
      if (!Number.isSafeInteger(flag?.addr)) continue;
      if (flag.size === 4 && /^amiga\.[A-Za-z_]\w*Base$/.test(flag.name)) {
        globals.set(flag.addr, flag.name.slice(6));
      } else if (
        /^global\.0x[\da-f]+$/i.test(flag.name) && !globals.has(flag.addr)
      ) {
        globals.set(flag.addr, "global_" + flag.addr.toString(16));
      }
    }
    return this.cache.amigaGlobals = globals;
  }

  /** pclntab is address-bound evidence, including names lost by flag sanitization. */
  getGoFunctionAt(addr: number): GoFunctionFact | undefined {
    if (!this.cache.goFunctions) {
      const functions = new Map<number, GoFunctionFact>();
      this.cache.goFunctions = functions;
      const symbols = this.loaderSymbols();
      // loader facts alone: scanning every symbol per call cost a quarter
      // second on a large binary
      const binary = this.cache.binary;
      binary.goBinary ??= this.getBinLang() === "go" ||
        symbols.some(({ name }) =>
          name?.startsWith("runtime.morestack") ||
          name?.startsWith("_runtime.morestack")
        ) ||
        [this.cmdJson("iSj")].flat().some((s) =>
          /(?:^|[._])gopclntab$/.test(s?.name ?? "")
        );
      if (binary.goBinary) {
        const data = this.cmdJson("i:go json") ??
          this.cmdJson("a:gopclntab json");
        const abi0Addresses = new Set(
          symbols.filter((s) => s.name?.endsWith(".abi0")).map((s) => s.vaddr),
        );
        for (const f of Array.isArray(data?.functions) ? data.functions : []) {
          const address = Number(f.addr);
          if (isAddress(address) && typeof f.name === "string") {
            const abi0 = abi0Addresses.has(address);
            functions.set(address, {
              addr: address,
              name: f.name,
              file: f.source_file,
              line: f.start_line,
              ...(abi0 ? { abi: "abi0" as const } : {}),
            });
          }
        }
      }
    }
    return this.cache.goFunctions.get(addr);
  }

  /** Source signatures are available only for proven Go ABIInternal functions. */
  getGoSignature(addr: number): GoSignature | undefined {
    const fact = this.getGoFunctionAt(addr);
    if (!fact || fact.abi === "abi0" || fact.name.endsWith(".abi0")) {
      return undefined;
    }
    return this.goMetadata()?.functions.get(addr);
  }

  getGoTypeAt(addr: number): GoType | undefined {
    return this.goMetadata()?.types.get(addr);
  }

  private goMetadata(): GoMetadata | undefined {
    if (this.cache.goMetadata !== undefined) {
      return this.cache.goMetadata ?? undefined;
    }
    this.cache.goMetadata = null;
    try {
      const sections = this.cmdJson("iSj");
      if (!Array.isArray(sections)) return undefined;
      const read = (suffix: string): Uint8Array | undefined => {
        const section = sections.find((s) =>
          new RegExp(`(?:^|[._])z?debug_${suffix}$`).test(s.name ?? "")
        );
        if (
          !section || !isReadRange(section.paddr, section.size) ||
          section.size > 16 * 1024 * 1024
        ) return undefined;
        const bytes = this.readFileBytes(section.paddr, section.size);
        return bytes ? goDebugSection(bytes) : undefined;
      };
      const info = read("info"), abbrev = read("abbrev");
      if (!info || !abbrev) return undefined;
      const base = this.symbolTable()?.find((s) =>
        /^_?runtime\.types$/.test(s.name ?? "")
      )?.vaddr ?? 0;
      this.cache.goMetadata = parseGoDebugInfo(
        info,
        abbrev,
        base,
        read("addr"),
      );
    } catch (error) {
      this.log.debug(`Go debug types unavailable: ${error}`);
    }
    return this.cache.goMetadata ?? undefined;
  }

  /** Read physical file bytes; compressed debug sections need not be mapped. */
  private readFileBytes(at: number, length: number): Uint8Array | undefined {
    if (!isReadRange(at, length) || length > 16 * 1024 * 1024) return undefined;
    const result = new Uint8Array(length);
    for (let offset = 0; offset < length; offset += 65536) {
      const size = Math.min(65536, length - offset);
      const bytes = this.cmdJson(
        `pxj ${size} @ 0x${(at + offset).toString(16)} @e:io.va=false`,
      );
      if (
        !Array.isArray(bytes) || bytes.length !== size ||
        !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
      ) return undefined;
      result.set(bytes, offset);
    }
    return result;
  }

  private isMachOReadOnly(at: number, length: number): boolean {
    if (!this.cache.machOReadOnly) {
      this.cache.machOReadOnly = [];
      const header = this.readFileBytes(0, 32);
      if (
        header && new DataView(header.buffer).getUint32(0, true) === 0xfeedfacf
      ) {
        const size = new DataView(header.buffer).getUint32(20, true);
        const commands = size <= 1024 * 1024
          ? this.readFileBytes(0, 32 + size)
          : undefined;
        if (commands) this.cache.machOReadOnly = machOReadOnlyRanges(commands);
      }
    }
    return this.cache.machOReadOnly.some((r) =>
      at >= r.start && at + length <= r.end
    );
  }

  /**
   * Source value of an IL2CPP string-literal slot: decode the metadata
   * token the binary stores there and read the literal r2unity flagged as
   * `str.unity.<index>`. Undefined unless every step is exact.
   */
  getIl2CppStringLiteral(slot: number): string | undefined {
    const raw = this.readBytes(slot, 8);
    if (!raw) return undefined;
    const little = this.getByteOrder() !== "big";
    const token = (little ? [...raw].reverse() : raw).reduce(
      (value, byte) => (value << 8n) | BigInt(byte),
      0n,
    );
    const index = il2cppStringLiteralIndex(token);
    if (index === undefined) return undefined;
    const name = `str.unity.${index}`;
    const rows = this.cmdJson(`fij 1 @ ${name}`);
    const flag = Array.isArray(rows)
      ? rows.find((row: any) => row?.name === name)
      : undefined;
    if (
      !flag || !Number.isSafeInteger(flag.addr) ||
      !Number.isSafeInteger(flag.size) || flag.size < 0 || flag.size > 0x10000
    ) return undefined;
    if (flag.size === 0) return "";
    const bytes = this.readBytes(flag.addr, flag.size);
    return bytes ? decodeUtf8(bytes) : undefined;
  }

  /** Raw bytes at an address via `pxj`; undefined when unreadable. */
  readBytes(addr: number, length: number): number[] | undefined {
    if (!isReadRange(addr, length)) {
      return undefined;
    }
    try {
      const out = this.cmdJson(`pxj ${length} @ 0x${addr.toString(16)}`);
      this.log.debug(
        `pxj ${length} @ 0x${addr.toString(16)} -> ${
          Array.isArray(out) ? `${out.length} bytes` : typeof out
        }`,
      );
      if (!Array.isArray(out)) return undefined;
      const bytes = out.map(Number);
      return bytes.every((byte) =>
          Number.isInteger(byte) && byte >= 0 && byte <= 255
        )
        ? bytes
        : undefined;
    } catch (e) {
      this.log.debug(`pxj failed at 0x${addr.toString(16)}: ${e}`);
      return undefined;
    }
  }

  isProfileCounter(addr: number): boolean {
    if (!isReadRange(addr, 8) || addr % 8) return false;
    const sections = this.cmdJson("iSj");
    return Array.isArray(sections) &&
      sections.some((s) =>
        /(?:^|\.)__llvm_prf_cnts$/.test(s.name) &&
        isReadRange(s.vaddr, s.vsize ?? s.size) && addr >= s.vaddr &&
        addr + 8 <= s.vaddr + (s.vsize ?? s.size)
      );
  }

  /** Static folding must never freeze mutable globals from the current IO image. */
  readReadOnlyBytes(addr: number, length: number): number[] | undefined {
    if (!isReadRange(addr, length)) return undefined;
    const sections = this.cmdJson("iSj");
    if (
      !Array.isArray(sections) ||
      !sections.some((s) =>
        typeof s.perm === "string" && s.perm.includes("r") &&
        (!s.perm.includes("w") ||
          String(s.name).includes("__DATA_CONST.") &&
            this.isMachOReadOnly(addr, length)) &&
        isReadRange(s.vaddr, s.vsize ?? s.size) &&
        addr >= s.vaddr && addr + length <= s.vaddr + (s.vsize ?? s.size)
      )
    ) return undefined;
    return this.readBytes(addr, length);
  }

  isSignalHandler(addr: number): boolean {
    if (!isAddress(addr)) return false;
    const refs = this.cmdJson(`axtj @ 0x${addr.toString(16)}`);
    if (
      !Array.isArray(refs) || refs.length !== 1 || refs[0]?.type !== "DATA" ||
      !isAddress(refs[0].fcn_addr)
    ) return false;
    const imports = this.cmdJson("iij");
    if (!Array.isArray(imports)) return false;
    const bin = this.cmdJson("ij")?.bin;
    if (bin?.arch !== "x86" || bin.bits !== 64 || bin.os !== "linux") {
      return false;
    }
    let blocks: AnalyzedBlockInfo[] | undefined;
    for (const imp of imports) {
      if (
        !["signal", "sigaction"].includes(imp?.name) || !isAddress(imp.plt) ||
        !this.isGnuLibcImport(imp.plt, imp.name)
      ) continue;
      blocks ??= this.analyzedBlocksAt(refs[0].fcn_addr, 512);
      if (
        blocks &&
        installsSignalHandler(blocks, addr, imp.plt, imp.name === "sigaction")
      ) return true;
    }
    return false;
  }

  // Resolve the dynamic symbol's own version. A binary may link libc but
  // import a same-named function from a different library.
  isGnuLibcImport(addr: number, name: string): boolean {
    const bin = this.cmdJson("ij")?.bin;
    if (bin?.bintype !== "elf" || !["little", "big"].includes(bin.endian)) {
      return false;
    }
    const imports = this.cmdJson("iij");
    if (!Array.isArray(imports)) return false;
    const ordinal = imports.find((imp) =>
      imp?.type === "FUNC" && imp.name === name && imp.plt === addr
    )?.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal <= 0) return false;
    const sections = this.cmdJson("iSj");
    if (!Array.isArray(sections)) return false;
    const table = sections.find((s) => s?.type === "GNU_VERSYM");
    if (!table || !(2 * ordinal + 2 <= table.size)) return false;
    const raw = this.readBytes(table.vaddr + 2 * ordinal, 2);
    if (raw?.length !== 2) return false;
    const version =
      (bin.endian === "little" ? raw[0] | raw[1] << 8 : raw[1] | raw[0] << 8) &
      0x7fff;
    if (version < 2) return false;
    const needs = this.cmdJson("iVj")?.[0]?.verneed;
    return Array.isArray(needs) &&
      needs.some((section) =>
        Array.isArray(section?.entries) &&
        section.entries.some((
          lib: {
            file_name: string;
            vernaux: { version: number; name: string }[];
          },
        ) =>
          lib?.file_name === "libc.so.6" && Array.isArray(lib.vernaux) &&
          lib.vernaux.some((v) =>
            v?.version === version && /^GLIBC_[0-9]/.test(v.name)
          )
        )
      );
  }

  // An FS override alone says nothing about the runtime's thread pointer.
  usesAmd64FsTls(): boolean {
    const bin = this.cmdJson("ij")?.bin;
    if (
      bin?.arch !== "x86" || bin.bits !== 64 || bin.class !== "ELF64" ||
      bin.bintype !== "elf" || bin.os !== "linux" ||
      this.getArchitecture() !== "x86" ||
      this.query("e asm.bits").trim() !== "64"
    ) return false;
    const libraries = this.cmdJson("ilj");
    return Array.isArray(libraries) && libraries.includes("libc.so.6");
  }

  // ARM EABI ELF e_flags declares the procedure call standard. VFP
  // instructions alone also occur in softfp code passing values in GPRs.
  usesArmHardFloat(): boolean {
    const bin = this.cmdJson("ij")?.bin;
    if (bin?.arch !== "arm" || bin.bintype !== "elf" || bin.class !== "ELF32") {
      return false;
    }
    const flags = Number(bin.flags);
    return Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff &&
      (flags >>> 24) === 5 && (flags & 0x600) === 0x400;
  }

  getByteOrder(): "little" | "big" | undefined {
    const endian = this.cmdJson("ij")?.bin?.endian;
    if (endian === "little" || endian === "big") return endian;
    const big = this.query("e cfg.bigendian").trim();
    return big === "true" ? "big" : big === "false" ? "little" : undefined;
  }

  /**
   * Decode a DEX string_data_item: a ULEB128 UTF-16 unit count followed by
   * MUTF-8 bytes and a NUL. radare2 lists only some DEX strings in `izj`, so
   * `const-string` pointers are decoded straight from the file. The decoded
   * unit count must match the header exactly; anything else is not a string.
   */
  getDexStringAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    const cache = this.cache.dexStringCache;
    if (cache.has(addr)) return cache.get(addr);
    let result: string | undefined;
    const header = this.readBytes(addr, 5);
    if (header && header.length === 5) {
      let size = 0;
      let shift = 0;
      let lebLength = 0;
      for (const byte of header) {
        size |= (byte & 0x7f) << shift;
        shift += 7;
        lebLength++;
        if ((byte & 0x80) === 0) break;
      }
      if (size >= 0 && size <= 16384) {
        const bytes = this.readBytes(addr + lebLength, size * 3 + 1);
        const decoded = bytes ? Radare2Client.decodeMutf8(bytes) : undefined;
        if (decoded !== undefined && decoded.length === size) {
          result = decoded;
        }
      }
    }
    cache.set(addr, result);
    return result;
  }

  /** MUTF-8 (CESU-8 with `C0 80` for NUL) up to the terminating NUL. */
  static decodeMutf8(bytes: number[]): string | undefined {
    const units: number[] = [];
    let index = 0;
    while (index < bytes.length) {
      const byte = bytes[index];
      if (byte === 0) return String.fromCharCode(...units);
      if (byte < 0x80) {
        units.push(byte);
        index += 1;
      } else if ((byte & 0xe0) === 0xc0) {
        const next = bytes[index + 1];
        if (next === undefined || (next & 0xc0) !== 0x80) return undefined;
        units.push(((byte & 0x1f) << 6) | (next & 0x3f));
        index += 2;
      } else if ((byte & 0xf0) === 0xe0) {
        const second = bytes[index + 1];
        const third = bytes[index + 2];
        if (
          second === undefined || third === undefined ||
          (second & 0xc0) !== 0x80 || (third & 0xc0) !== 0x80
        ) return undefined;
        units.push(
          ((byte & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f),
        );
        index += 3;
      } else {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Exact Java/Dalvik method metadata at an address. `fd` deliberately returns
   * a flag-safe spelling, but `isj.` retains the JVM descriptor needed by the
   * Java renderer for source types and the real method name.
   */
  getJavaMethodAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    const cache = this.cache.javaMethodCache;
    if (cache.has(addr)) return cache.get(addr);

    const lang = this.getBinLang();
    if (/^java(?:\s|$)/i.test(lang) && !this.cache.javaClassLoaded) {
      this.cache.javaClassLoaded = true;
      // JVM symbols omit descriptors. Use the declaration at the code
      // address, which also disambiguates overloads and constructors.
      try {
        const cls = this.cmdJson("java prototypes j");
        if (typeof cls?.name === "string" && Array.isArray(cls.methods)) {
          for (const m of cls.methods) {
            if (
              !isAddress(m?.addr) || typeof m.name !== "string" ||
              typeof m.signature !== "string"
            ) continue;
            const raw = "L" + cls.name + ";.method." + m.name + m.signature;
            if (!parseJavaMethodDescriptor(raw)) continue;
            cache.set(m.addr, raw);
            if (typeof m.is_static === "boolean") {
              this.cache.javaStatic.set(m.addr, m.is_static);
            }
          }
        }
      } catch (e) {
        this.log.debug(`Java class metadata unavailable: ${e}`);
      }
      if (cache.has(addr)) return cache.get(addr);
    }
    if (!/^(?:dalvik|java)$/.test(lang)) {
      cache.set(addr, undefined);
      return undefined;
    }

    let result: string | undefined;
    try {
      const symbol = this.firstSymbolAt(addr);
      const candidate = symbol?.realname ?? symbol?.name;
      const normalized = candidate?.replace(/^imp\./, "");
      if (normalized && /\.method\.[^.(]+\([^)]*\).+$/.test(normalized)) {
        result = normalized;
      }
    } catch (e) {
      this.log.debug(`isj. Java method lookup failed: ${e}`);
    }
    cache.set(addr, result);
    return result;
  }

  getJavaStaticAt(addr: number): boolean | undefined {
    this.getJavaMethodAt(addr);
    return this.cache.javaStatic.get(addr);
  }

  /** Exact canonical CLR method metadata at a managed method body address. */
  getCSharpMethodAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    const cache = this.cache.csharpMethodCache;
    if (cache.has(addr)) return cache.get(addr);

    const isCil = /^(?:cil|msil|dotnet|csharp)$/i.test(
      this.getBinLang(),
    );

    let result: string | undefined;
    if (isCil) {
      try {
        const symbol = this.firstSymbolAt(addr);
        const candidates = [symbol?.realname, symbol?.rawname, symbol?.name];
        for (const candidate of candidates) {
          if (typeof candidate !== "string") continue;
          const normalized = candidate.replace(/^imp\./, "");
          if (parseCSharpMethodSignature(normalized)) {
            result = normalized;
            break;
          }
        }
      } catch (e) {
        this.log.debug(`isj. C# method lookup failed: ${e}`);
      }
    }

    // IL2CPP is native machine code, so its binary language is C/C++ rather
    // than CIL. r2unity attaches the exact managed signature as a Method:
    // comment at every recovered method pointer.
    if (!result) {
      result = csharpMethodSignatureFromComment(this.getCommentAt(addr));
    }
    cache.set(addr, result);
    return result;
  }

  getFunctionDisassembly(addr: number): DisassemblyLine[] {
    if (!isAddress(addr)) return [];
    const ops = this.cmdJson(
      `pdfj @e:asm.pseudo=0 @e:scr.color=0 @ 0x${addr.toString(16)}`,
    )?.ops;
    if (!Array.isArray(ops)) return [];
    return ops.flatMap((op) => {
      const addr = op?.addr ?? op?.offset;
      const opcode = op?.disasm ?? op?.opcode;
      return Number.isSafeInteger(addr) && addr >= 0 &&
          typeof opcode === "string"
        ? [{ addr, opcode: opcode.replace(/[\r\n\t]/g, " ") }]
        : [];
    });
  }

  private graphAt(addr: number): AnalyzedBlockInfo[] | undefined {
    const at = ` @ 0x${addr.toString(16)}`;
    // Some hosts reject unknown commands, others accept the suffix but
    // return the old compact graph. Inspect the response, not the version.
    let detailed;
    try {
      detailed = this.cmdJson("agfj+" + at)?.[0];
    } catch {
      // Restricted command bridges can support only the original spelling.
    }
    const graph = (detailed?.addr === undefined || detailed.addr === addr) &&
        Array.isArray(detailed?.blocks) && detailed.blocks.length
      ? detailed
      : this.cmdJson("agfj" + at)?.[0];
    const blocks: AnalyzedBlockInfo[] = graph?.blocks;
    if (!Array.isArray(blocks) || !blocks.length) return;
    // id, mnemonic and delay are unconditional in a detailed instruction.
    // Operand and register lists depend on the architecture plugin.
    const complete = blocks.every((block) =>
      Array.isArray(block.ops) &&
      block.ops.every((op) =>
        op.type === "data" || op.type === "invalid" ||
        (hasInstructionBytes(op) && Number.isSafeInteger(op.id) &&
          typeof op.mnemonic === "string" && Number.isSafeInteger(op.delay) &&
          op.delay! >= 0)
      )
    );
    return complete
      ? blocks
      : this.enrichOpsWithStructuredOperands(blocks, addr);
  }

  getFunctionCFG(addr: number): FunctionCFG {
    if (!isAddress(addr)) {
      throw new RangeError(`Invalid function address: ${addr}`);
    }
    this.log.info(`Fetching CFG for function @0x${addr.toString(16)}`);
    const graphBlocks = this.graphAt(addr);
    const blocks = graphBlocks ?? this.analyzedBlocksAt(addr);
    if (!blocks?.length) {
      throw new Error(`No CFG data for function at 0x${addr.toString(16)}`);
    }
    return {
      attributes: this.getFunctionAt(addr)?.attributes,
      blocks: blocks.map((b) => {
        const succs = Array.isArray(b.succs)
          ? b.succs.filter((addr) => typeof addr === "number")
          : [];
        return {
          addr: b.addr,
          size: b.size,
          jump: typeof b.jump === "number" ? b.jump : undefined,
          fail: typeof b.fail === "number" ? b.fail : undefined,
          ops: b.ops || [],
          succs,
          rawSwitchOp: b.switch_op || b.switchop,
          provenance: [graphBlocks ? "r2-agfj" : "r2-afbj"],
        };
      }),
      exceptionHandlers: this.getExceptionHandlers(addr),
    };
  }

  /** Some r2 builds omit zero-address functions from agfj despite valid afbj. */
  private analyzedBlocksAt(
    addr: number,
    budget = Infinity,
  ): AnalyzedBlockInfo[] | undefined {
    if (this.getFunctionAt(addr)?.addr !== addr) return;
    const rows = this.cmdJson(`afbj @ 0x${addr.toString(16)}`);
    if (!Array.isArray(rows) || !rows.length) return;
    const blocks: AnalyzedBlockInfo[] = [];
    for (const block of rows) {
      if (
        !isReadRange(block?.addr, block?.size) ||
        !Number.isSafeInteger(block.ninstr) || block.ninstr <= 0
      ) return;
      budget -= block.ninstr;
      if (budget < 0) return;
      const ops = this.getOpsAt(block.addr, block.ninstr);
      if (ops.length !== block.ninstr) return;
      let next = block.addr;
      for (const op of ops) {
        if (
          (op.addr ?? op.offset) !== next || op.size === undefined ||
          !isReadRange(next, op.size) ||
          op.size > block.addr + block.size - next
        ) return;
        next += op.size;
      }
      if (next !== block.addr + block.size) return;
      blocks.push({
        ...block,
        ops,
        succs: [...new Set([block.jump, block.fail].filter(isAddress))],
      });
    }
    return blocks;
  }

  /**
   * Read standard loader exception metadata once and retain only well-formed
   * regions belonging to the requested function. Older r2 versions either
   * return no `iwj` data or non-JSON text; both degrade to an empty list.
   */
  getExceptionHandlers(addr: number): ExceptionHandlerInfo[] {
    // `trycatch=false` hides exception metadata from the whole pipeline: no
    // handler facts reach the IR, so no try/catch region is ever formed and
    // landing-pad code reads as plain control flow.
    if (
      !(this.settings?.tryCatch ??
        GlobalConfig.getBoolean("trycatch") !== false)
    ) return [];
    if (!this.cache.exceptionHandlers) {
      const raw = this.cmdJson("iwj");
      const handlers: ExceptionHandlerInfo[] = [];
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          const index = Number(entry?.index);
          const source = Number(entry?.source);
          const from = Number(entry?.from);
          const to = Number(entry?.to);
          const handler = Number(entry?.handler);
          const filter = Number(entry?.filter ?? 0);
          if (
            ![index, source, from, to, handler, filter].every(
              Number.isFinite,
            ) ||
            from >= to
          ) {
            continue;
          }
          const kind = entry?.kind === "catch" || entry?.kind === "cleanup" ||
              entry?.kind === "filter"
            ? entry.kind
            : undefined;
          const typeFilter = Number(entry?.typeFilter);
          handlers.push({
            index,
            source,
            from,
            to,
            handler,
            filter,
            ...(kind ? { kind } : {}),
            ...(Number.isFinite(typeFilter) ? { typeFilter } : {}),
            ...(typeof entry?.type === "string" && entry.type
              ? { type: entry.type }
              : {}),
            ...(entry?.catchAll === true ? { catchAll: true } : {}),
          });
        }
      }
      this.cache.exceptionHandlers = handlers;
      this.log.debug(`Loaded ${handlers.length} exception handlers from iwj`);
    }
    if (!this.cache.exceptionHandlersByFunction) {
      const byFunction = new Map<number, ExceptionHandlerInfo[]>();
      for (const handler of this.cache.exceptionHandlers) {
        const handlers = byFunction.get(handler.source) ?? [];
        handlers.push(handler);
        byFunction.set(handler.source, handlers);
      }
      this.cache.exceptionHandlersByFunction = byFunction;
    }
    const owned = this.cache.exceptionHandlersByFunction.get(addr) ?? [];
    this.log.debug(
      `Function 0x${addr.toString(16)} owns ${owned.length} exception handlers`,
    );
    return [...owned];
  }

  getCallSetupAt(addr: number, count: number): InstructionInfo[] {
    if (
      !isAddress(addr) || !Number.isSafeInteger(count) || count <= 0 ||
      count > 32
    ) return [];
    const blocks = this.cmdJson(`abj @ 0x${addr.toString(16)}`);
    if (!Array.isArray(blocks) || blocks.length !== 1) return [];
    const insns = blocks[0]?.instrs;
    if (!Array.isArray(insns)) return [];
    const end = insns.indexOf(addr);
    if (end < 1) return [];
    const start = Math.max(0, end - count);
    const ops = this.getOpsAt(insns[start], end - start);
    if (
      ops.length !== end - start ||
      ops.some((op, i) =>
        !op.size || op.addr !== insns[start + i] ||
        op.addr + op.size !== insns[start + i + 1]
      )
    ) return [];
    return ops;
  }

  getOpsAt(addr: number, count: number): InstructionInfo[] {
    if (!isAddress(addr) || !Number.isSafeInteger(count) || count <= 0) {
      return [];
    }
    const ops = this.cmdJson(`aoj ${count} @ 0x${addr.toString(16)}`);
    return Array.isArray(ops) ? ops : [];
  }

  readHex(addr: number, size: number): string {
    if (!isReadRange(addr, size)) return "";
    return this.query(`p8 ${size} @ 0x${addr.toString(16)}`).trim();
  }

  readPointerTable(
    addr: number,
    width: number,
    count: number,
  ): Array<{ value: number }> {
    if (
      !Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(count) || count <= 0 ||
      !isReadRange(addr, width * count)
    ) return [];
    const out = this.cmdJson(`pv${width}j ${count} @ 0x${addr.toString(16)}`);
    return Array.isArray(out) ? out : [];
  }

  // agfj in r2 6.2.1 omits fields such as opex, mnemonic and cond.
  // Read them with a single linear aoj query when the block is contiguous.
  private enrichOpsWithStructuredOperands(
    blocks: AnalyzedBlockInfo[],
    addr: number,
  ): AnalyzedBlockInfo[] {
    const ops = blocks.length === 1 && Array.isArray(blocks[0].ops)
      ? blocks[0].ops
      : undefined;
    if (ops?.length && this.hasContiguousOps(ops, addr)) {
      const structured = this.structuredOpsByAddress(addr, ops.length);
      const merged = ops.map((op) => this.mergeStructuredOp(op, structured));
      if (merged.every((op, index) => op !== ops[index])) {
        return [{ ...blocks[0], ops: merged }];
      }
    }

    // Keep the padded linear read for sparse CFGs and incomplete decodes.
    const opCount = blocks.reduce(
      (count, block) =>
        count + (Array.isArray(block.ops) ? block.ops.length : 0),
      0,
    );
    if (opCount === 0) return blocks;

    const structured = this.structuredOpsByAddress(addr, opCount + 32);
    // A linear decode can miss whole runs in a sparse graph. Read each
    // uncovered run once and still validate instruction identity below.
    if (blocks.length > 1) {
      const missing = blocks.flatMap((block) => block.ops ?? [])
        .map((op) => ({ addr: op.addr ?? op.offset, size: op.size }))
        .filter((op) => isAddress(op.addr) && !structured.has(op.addr))
        .sort((a, b) => a.addr - b.addr);
      for (let i = 0; i < missing.length;) {
        const start = i++;
        while (
          i < missing.length && i - start < 256 &&
          missing[i - 1].addr + (missing[i - 1].size ?? 0) === missing[i].addr
        ) i++;
        const rows = this.structuredOpsByAddress(
          missing[start].addr,
          i - start,
        );
        for (const [address, row] of rows) {
          if (!structured.has(address)) structured.set(address, row);
        }
      }
    }
    if (structured.size === 0) return blocks;

    return blocks.map((block) => ({
      ...block,
      ops: (block.ops || []).map((op) =>
        this.mergeStructuredOp(op, structured)
      ),
    }));
  }

  private hasContiguousOps(ops: InstructionInfo[], addr: number): boolean {
    let next = addr;
    for (const op of ops) {
      if (
        (op?.addr ?? op?.offset) !== next || op.size === undefined ||
        !isReadRange(next, op.size)
      ) return false;
      next += op.size;
    }
    return true;
  }

  private structuredOpsByAddress(
    addr: number,
    count: number,
  ): Map<number, InstructionInfo> {
    if (!isAddress(addr) || !Number.isSafeInteger(count) || count <= 0) {
      return new Map();
    }
    const ops: InstructionInfo[] | undefined =
      this.context.pipe.analysis?.operands(addr, count) ??
        this.cmdJson(`aoj ${count} @ 0x${addr.toString(16)}`);
    const byAddress = new Map<number, InstructionInfo>();
    if (!Array.isArray(ops)) return byAddress;
    for (const op of ops) {
      const opAddr = op?.addr ?? op?.offset;
      if (typeof opAddr === "number") byAddress.set(opAddr, op);
    }
    return byAddress;
  }

  private mergeStructuredOp(
    op: InstructionInfo,
    structured: Map<number, InstructionInfo>,
  ): InstructionInfo {
    const opAddr = op?.addr ?? op?.offset;
    const match = typeof opAddr === "number"
      ? structured.get(opAddr)
      : undefined;
    if (!match) return op;
    // A group or predicate belongs to the exact encoding. Sparse scalar
    // metadata can still be enriched when an older graph omits the bytes.
    if (
      (match.opex?.packet || match.opex?.simt) &&
      (!hasInstructionBytes(op) || !hasInstructionBytes(match))
    ) return op;
    if (
      typeof op.size === "number" && typeof match.size === "number" &&
        op.size !== match.size ||
      typeof op.bytes === "string" && typeof match.bytes === "string" &&
        op.bytes.toLowerCase() !== match.bytes.toLowerCase()
    ) return op;
    const delay = op.delay ?? match.delay;
    return {
      ...op,
      id: op.id ?? match.id,
      val: op.val ?? match.val,
      regs_read: op.regs_read ?? match.regs_read,
      regs_write: op.regs_write ?? match.regs_write,
      mnemonic: op.mnemonic ?? match.mnemonic,
      type: op.type ?? match.type,
      cond: op.cond ?? match.cond,
      opex: op.opex && match.opex
        ? { ...match.opex, ...op.opex }
        : op.opex ?? match.opex,
      immbase: op.immbase ?? match.immbase,
      nword: op.nword ?? match.nword,
      ptrsize: op.ptrsize ?? match.ptrsize,
      delay: delay !== undefined && Number.isSafeInteger(delay) && delay >= 0
        ? delay
        : undefined,
    };
  }

  /**
   * Descriptor-backed native method facts materialized by radare2's JNI
   * analysis plugin.  radare2 does not expose this namespace as structured
   * JSON yet, so read its complete key/value dump once and index by native
   * function address.
   */
  getJNINativeMethodFact(addr: number): JNINativeMethodFact | undefined {
    if (!this.cache.jniNativeMethodsByAddress) {
      this.cache.jniNativeMethodsByAddress = this.loadJNINativeMethodFacts();
    }
    return this.cache.jniNativeMethodsByAddress.get(addr);
  }

  private loadJNINativeMethodFacts(): Map<number, JNINativeMethodFact> {
    const result = new Map<number, JNINativeMethodFact>();
    const tables = new Map<number, number>();
    const methods = new Map<string, Record<string, string | number>>();
    let dump = "";
    try {
      dump = this.query("k anal/jni/*");
    } catch (e) {
      this.log.debug(`JNI fact query failed: ${e}`);
      return result;
    }

    for (const rawLine of dump.split(/\r?\n/)) {
      const equal = rawLine.indexOf("=");
      if (equal < 1) continue;
      const key = rawLine.slice(0, equal).trim();
      const value = rawLine.slice(equal + 1).trim();

      const tableMatch = key.match(/^table\.(\d+)\.addr$/);
      if (tableMatch) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) tables.set(Number(tableMatch[1]), parsed);
        continue;
      }

      const methodMatch = key.match(
        /^table\.(\d+)\.method\.(\d+)\.([a-z_]+)$/,
      );
      if (!methodMatch) continue;
      const tableIndex = Number(methodMatch[1]);
      const methodIndex = Number(methodMatch[2]);
      const id = `${tableIndex}:${methodIndex}`;
      const method = methods.get(id) ?? { tableIndex, methodIndex };
      method[methodMatch[3]] = value;
      methods.set(id, method);
    }

    for (const raw of methods.values()) {
      const functionAddr = Number(raw.function);
      const name = typeof raw.name === "string" ? raw.name : "";
      const descriptor = typeof raw.descriptor === "string"
        ? raw.descriptor
        : "";
      if (!Number.isFinite(functionAddr) || !name || !descriptor) continue;
      const numberField = (field: string): number | undefined => {
        const value = Number(raw[field]);
        return Number.isFinite(value) ? value : undefined;
      };
      const stringField = (field: string): string | undefined => {
        const value = raw[field];
        return typeof value === "string" && value ? value : undefined;
      };
      const tableIndex = Number(raw.tableIndex);
      const fact: JNINativeMethodFact = {
        tableIndex,
        methodIndex: Number(raw.methodIndex),
        tableAddr: tables.get(tableIndex),
        recordAddr: numberField("record"),
        functionAddr,
        name,
        descriptor,
        definition: stringField("definition"),
        jniDefinition: stringField("jni_definition"),
        receiverType: stringField("receiver_type"),
        analysisName: stringField("analysis_name"),
      };
      // Several Java declarations may legitimately share one native body.
      // Keep the first table-order fact: callers asking for one fact get a
      // deterministic answer without silently replacing it with a later alias.
      if (!result.has(functionAddr)) result.set(functionAddr, fact);
    }
    return result;
  }

  /**
   * Fetch a function's signature via `afsj @ addr` (return type + typed args).
   * Missing analysis stays missing; querying a signature never runs inference.
   */
  getFunctionSignature(addr: number): AnalyzedSignature | null {
    if (!isAddress(addr)) return null;
    const cache = this.cache.signatureCache;
    if (cache.has(addr)) return cache.get(addr)!;

    this.log.info(`Fetching signature @0x${addr.toString(16)}: afsj`);
    const sig = this.rawFunctionSignature(addr);
    const raw = sig && typeof sig === "object" ? sig : null;
    let result = this.overlayHermesFunctionSignature(
      addr,
      this.overlayCSharpFunctionSignature(
        addr,
        this.overlayCPlusPlusFunctionSignature(
          addr,
          this.overlayJNIFunctionSignature(
            addr,
            this.overlayNativeSourceSignature(addr, raw),
          ),
        ),
      ),
    );
    const summary = this.getFunctionSummary(addr);
    if (
      (summary?.forwardTarget || summary?.attributes.library) &&
      result?.reflowExactSignature !== true
    ) {
      const target = summary.forwardTarget;
      const prototype = !target || target.address === undefined
        ? this.getFunctionType(target?.name ?? summary.name)
        : this.getFunctionSignature(target.address);
      const ret = prototype?.ret ?? prototype?.return;
      if (typeof ret === "string" && Array.isArray(prototype?.args)) {
        const cc = this.getCallConventionRegs(addr);
        result = {
          ...result,
          ret,
          argc: prototype.args.length,
          args: prototype.args.map((arg, i) => ({
            ...arg,
            cc: arg.cc ?? cc?.args[i],
          })),
          reflowExactSignature: true,
        };
      }
    }
    const go = this.getGoFunctionAt(addr);
    if (go && result) {
      // Go DWARF describes unnamed results as artificial ~rN parameters.
      // afsj represents those as C inputs and reports void. Let Go ABI
      // recovery determine the actual result type, including generic shapes.
      if (
        go.abi !== "abi0" && !result.reflowExactSignature &&
        result.ret === "void" &&
        result.args?.some((arg: SignatureArgument) => arg.name === "~r0")
      ) {
        const args = result.args.filter((arg: SignatureArgument) =>
          !/^~r\d+$/.test(arg.name ?? "")
        );
        result = { ...result, ret: null, args, argc: args.length };
      }
      result.reflowDisplayName = go.name;
      const runtime = goRuntimePrototype(go.name);
      if (runtime || /(?:^|\.)(?:main|init(?:\.\d+)?)$/.test(go.name)) {
        const cc = this.getCallConventionRegs(addr);
        const prototype = runtime ?? { ret: "void", args: [] };
        Object.assign(result, prototype, {
          argc: prototype.args.length,
          args: prototype.args.map((arg, i) => ({ ...arg, cc: cc?.args[i] })),
          reflowExactSignature: true,
        });
      }
    }
    this.cache.signatureCache.set(addr, result);
    return result;
  }

  /** Preserve address-bound source parameters omitted by machine liveness. */
  private overlayNativeSourceSignature(
    addr: number,
    signature: AnalyzedSignature | null,
  ): AnalyzedSignature | null {
    if (this.getGoFunctionAt(addr)) return signature;
    const language = this.getBinLang();
    if (
      language && !/^(?:c|c\+\+|cpp|cxx|objc|objective-c|rust)$/i.test(language)
    ) {
      return signature;
    }
    const rows = this.functionInfoAt(addr);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    const source = this.linkedSourcePrototype(addr) ?? nativeSourcePrototype(
      row?.addr === addr && this.context.pipe.analysis && !row.signature
        ? { ...row, ...this.context.pipe.analysis.sourceInfo(addr) }
        : row,
      addr,
    );
    if (!source) {
      const written = this.cache.binary.exported.get(addr)?.signature;
      if (written && signature && matchesExport(signature, written)) {
        return {
          ...signature,
          reflowExactSignature: false,
          reflowInferredSignature: true,
        };
      }
      // afsj leaves ret null for analysis guesses. A stored typed prototype
      // supplies its full arity; flat ESIL input scans must not extend it.
      return typeof signature?.ret === "string" &&
          Array.isArray(signature.args) &&
          signature.argc === signature.args.length
        ? { ...signature, reflowExactSignature: true }
        : signature;
    }
    const bits = Number(this.cmdJson("ij")?.bin?.bits);
    const rust = language === "rust";
    if (rust && row?.rust?.nocall) return signature;
    const rustSupported = (name: string, result = false): boolean => {
      const type = rustScalarType(name, bits);
      return !!type &&
        (result && type.name === "void" || type.size > 0 && type.size <= bits);
    };
    if (
      !(rust
        ? rustSupported(source.ret, true) &&
          source.args.every((a) => rustSupported(a.type))
        : nativePrototypeGprTypes(
          source,
          bits,
          (name) => this.getTypeAlias(name),
          (name) => this.getBaseTypeSizes().get(name),
        ))
    ) return signature;
    const registers = this.getCallConventionRegs(addr)?.args;
    if (!registers || source.args.length > registers.length) return signature;
    return {
      ...(signature || {}),
      name: source.name,
      ret: rust ? rustScalarType(source.ret, bits)!.name : source.ret,
      argc: source.args.length,
      args: source.args.map((arg, index) => ({
        ...arg,
        ...(rust ? { type: rustScalarType(arg.type, bits)!.name } : {}),
        cc: registers[index],
      })),
      reflowExactSignature: true,
      reflowNativeSourceSignature: true,
      ...(rust ? { reflowDisplayName: row?.name ?? source.name } : {}),
    };
  }

  /**
   * HBC function headers expose source arity through symbol metadata. Hermes
   * counts the implicit `this` frame slot in cc_arg_count, so only the
   * remaining slots become JavaScript parameters. They deliberately carry no
   * `cc` storage: LoadParam addresses a call frame, not an HBC register.
   */
  private overlayHermesFunctionSignature(
    addr: number,
    signature: AnalyzedSignature | null,
  ): AnalyzedSignature | null {
    if (this.cache.hermesBinary === undefined) {
      const info = this.cmdJson("ij") || {};
      const arch = String(info?.bin?.arch || "");
      const bintype = String(info?.bin?.bintype || info?.core?.type || "");
      const format = String(info?.core?.format || "");
      this.cache.hermesBinary = arch === "hbc" ||
        /hermes/i.test(bintype) || /^hbc(?:\.|$)/i.test(format);
    }
    if (!this.cache.hermesBinary) return signature;

    let symbol: LoaderSymbol | undefined;
    try {
      const found = this.symbolAt(addr);
      if (found?.vaddr === undefined || found.vaddr === addr) symbol = found;
    } catch (e) {
      this.log.debug(`isj. Hermes signature lookup failed: ${e}`);
    }

    const rawName = symbol?.realname ?? symbol?.name ?? signature?.name ?? "";
    const displayName = rawName
      .replace(/^sym\./, "")
      .replace(/_0x[0-9a-f]+$/i, "") || `function_${addr.toString(16)}`;
    const frameArgCount = Number(symbol?.cc_arg_count);
    const retCount = Number(symbol?.ret_count);
    const flags = new Set(this.stringFlags(symbol?.flags));
    const hasArity = Number.isInteger(frameArgCount) && frameArgCount >= 0;
    const hasReturn = Number.isInteger(retCount) && retCount >= 0;
    const args = hasArity
      ? Array.from(
        { length: Math.max(0, frameArgCount - 1) },
        (_, index) => ({ name: `param${index}`, type: "dynamic" }),
      )
      : Array.isArray(signature?.args)
      ? signature.args
      : [];

    return {
      ...(signature || {}),
      name: rawName || signature?.name,
      ret: hasReturn ? (retCount > 0 ? "dynamic" : "void") : signature?.ret,
      argc: args.length,
      args,
      ...(hasArity && hasReturn ? { reflowExactSignature: true } : {}),
      reflowDisplayName: displayName,
      reflowJavaScriptVm: "hermes",
      reflowAsync: flags.has("async"),
      reflowGenerator: flags.has("generator"),
    };
  }

  /** Replace C ABI guesses with the canonical CLR method signature. */
  private overlayCSharpFunctionSignature(
    addr: number,
    signature: AnalyzedSignature | null,
  ): AnalyzedSignature | null {
    const raw = this.getCSharpMethodAt(addr);
    const method = parseCSharpMethodSignature(raw);
    if (!method) return signature;

    const native = !/^(?:cil|msil|dotnet|csharp)$/i.test(this.getBinLang());
    const abi = managedRegisters(
      native ? this.getCallConventionRegs(addr)?.args ?? [] : [],
    );
    const returnRegister = abi.result(method.returnType);
    let known = true;
    const location = (slot: number, type: string, scalar: boolean) => {
      const reg = known ? abi.argument(type, scalar) : undefined;
      if (!reg && !scalar && !abi.result(type)) known = false;
      return reg ?? `a${slot}`;
    };
    let slot = 0;
    const args: SignatureArgument[] = [];
    if (method.isInstance) {
      args.push({
        name: "this",
        type: method.owner,
        cc: location(slot++, "", true),
      });
    }
    for (let index = 0; index < method.parameters.length; index++) {
      const parameter = method.parameters[index];
      args.push({
        name: parameter.name || `arg${index}`,
        type: `${parameter.type}${parameter.byRef ? " &" : ""}`,
        cc: location(
          slot++,
          parameter.byRef ? "" : parameter.type,
          csharpTakesOneGeneralRegister(parameter),
        ),
      });
    }
    return {
      ...(signature || {}),
      name: method.raw,
      ret: method.returnType,
      argc: args.length,
      args,
      reflowExactSignature: true,
      reflowCSharpSignature: method.raw,
      ...(returnRegister ? { reflowReturnRegister: returnRegister } : {}),
    };
  }

  /** Replace ABI-width guesses with demangler-backed C++ parameter types. */
  private overlayCPlusPlusFunctionSignature(
    addr: number,
    signature: AnalyzedSignature | null,
    includeLocations = true,
  ): AnalyzedSignature | null {
    if (!/^(?:c\+\+|cpp|cxx)$/i.test(this.getBinLang())) {
      return signature;
    }
    const method = this.getCPlusPlusFunctionAt(addr);
    if (!method) return signature;

    const oldArgs = Array.isArray(signature?.args) ? signature.args : [];
    const registers = includeLocations
      ? this.getCallConventionRegs(addr)?.args || []
      : [];
    // A non-const method can lack a classname when no RTTI, constructors or
    // qualified siblings identify the class. A scope alone could also be a
    // namespace. Only infer a receiver from a complete extra register slot.
    const stream = streamMemberOwner(method);
    let owner = method.owner ?? stream;
    if (
      !owner && !method.isStatic && !signature?.ret &&
      !signature?.reflowExactSignature && /^_+ZN/.test(method.rawName ?? "") &&
      registers[0] === "x0" &&
      oldArgs.length === method.parameterTypes.length + 1 &&
      oldArgs.every((arg, i) =>
        registers[i] && arg.cc === registers[i] &&
        this.isAutoArgumentName(arg.name ?? "")
      ) &&
      method.parameterTypes.every((text) => {
        if (/[*&]\s*$/.test(text)) return true;
        const scalar = parseCTypeShape(text)?.scalar;
        return scalar &&
          ["integer", "character", "boolean"].includes(scalar.category) &&
          scalar.bits <= 64;
      })
    ) {
      // AArch64 passes indirect results in x8. Aggregates and floating-point
      // parameters could otherwise invalidate this count of integer slots.
      owner = /^([\w:]+)::\w+$/.exec(method.qualifiedName)?.[1];
    }
    const instance = !!owner && !method.isStatic &&
      (!!stream || method.isConstructor || method.isDestructor ||
        method.isConst ||
        method.isVirtual || oldArgs.length > method.parameterTypes.length);
    const args: SignatureArgument[] = [];
    let slot = 0;
    const located = (
      index: number,
      name: string,
      type: string,
    ): SignatureArgument => {
      const old = oldArgs[index];
      const cc = typeof old?.cc === "string" ? old.cc : registers[index];
      return cc ? { name, type, cc } : { name, type };
    };
    if (instance && owner) {
      args.push(located(
        slot,
        "this",
        `${method.isConst ? "const " : ""}${owner} *`,
      ));
      slot++;
    }
    for (let index = 0; index < method.parameterTypes.length; index++, slot++) {
      const oldName = String(oldArgs[slot]?.name || "");
      const name = oldName && !this.isAutoArgumentName(oldName)
        ? oldName
        : `arg${index + 1}`;
      args.push(located(slot, name, method.parameterTypes[index]));
    }
    return {
      ...(signature || {}),
      name: method.qualifiedName,
      ret: method.isConstructor || method.isDestructor
        ? "void"
        : method.returnType ?? signature?.ret,
      argc: args.length,
      args,
      reflowExactSignature: true,
      reflowDisplayName: method.qualifiedName,
      reflowCPlusPlusFunction: method.signature,
      reflowCPlusPlusInstance: instance,
    };
  }

  private overlayJNIFunctionSignature(
    addr: number,
    signature: AnalyzedSignature | null,
  ): AnalyzedSignature | null {
    const fact = this.getJNINativeMethodFact(addr);
    if (fact) {
      const prototype = jniNativeMethodPrototype(
        fact.analysisName || fact.name,
        fact.descriptor,
        { isStatic: fact.receiverType === "jclass" },
      );
      if (prototype) {
        const args = prototype.args.map((arg, index) => ({
          ...arg,
          name: index === 1 ? "receiver" : arg.name,
        }));
        this.preserveKnownJNIReceiver(
          args,
          signature,
          fact.receiverType,
          addr,
        );
        const nativeSignature = this.signatureFromJNIPrototype(
          addr,
          { ...prototype, args },
          signature,
          fact.analysisName,
        );
        nativeSignature.reflowDisplayName = /^jni[._]/.test(
            fact.analysisName || "",
          )
          ? fact.analysisName
          : `jni.${fact.name}.${addr.toString(16)}`;
        return nativeSignature;
      }
    }

    const name = typeof signature?.name === "string" && signature.name
      ? signature.name
      : this.getNameAt(addr) || "";
    const baseName = normalizeJNIName(name);
    if (isJNIExportName(baseName)) {
      return this.overlayJavaNativeBaseSignature(addr, signature, name);
    }

    const lifecycle = jniPrototype(baseName);
    if (lifecycle) {
      return this.signatureFromJNIPrototype(
        addr,
        lifecycle,
        signature,
        name || lifecycle.name,
      );
    }
    return signature;
  }

  private signatureFromJNIPrototype(
    addr: number,
    prototype: ExportedFunctionSignature,
    existing: AnalyzedSignature | null,
    name?: string,
  ): AnalyzedSignature {
    const regs = this.getCallConventionRegs(addr)?.args || [];
    const oldArgs = Array.isArray(existing?.args) ? existing.args : [];
    const abi = managedRegisters(regs, true);
    const locations = prototype.args.map((arg) => abi.argument(arg.type));
    const hasAuthoritativeAArch64Locations = regs[0]?.toLowerCase() === "x0";
    const args = prototype.args.map((arg, index) => {
      // Once either AArch64 register bank is exhausted the value is stack
      // passed. r2 occasionally wraps its observed cc list back through x0,
      // flags, and unrelated registers; never resurrect those guesses for an
      // exact descriptor-backed prototype.
      const cc = locations[index] ||
        (!hasAuthoritativeAArch64Locations ? oldArgs[index]?.cc : undefined);
      const existingArg = cc
        ? oldArgs.find((candidate) => this.sameABIRegister(candidate?.cc, cc))
        : oldArgs[index];
      const existingName = String(existingArg?.name || "");
      const name = existingName && !this.isAutoArgumentName(existingName)
        ? existingName
        : arg.name;
      return cc ? { ...arg, name, cc } : { ...arg, name };
    });
    const returnRegister = abi.result(prototype.ret);
    return {
      ...(existing || {}),
      name: name || existing?.name || prototype.name,
      ret: prototype.ret,
      argc: args.length,
      args,
      // Descriptor-backed registrations and VM entry points are complete
      // prototypes. Observed register reads must not grow them again later.
      reflowExactSignature: true,
      ...(returnRegister ? { reflowReturnRegister: returnRegister } : {}),
    };
  }

  private preserveKnownJNIReceiver(
    prototypeArgs: Array<{ name: string; type: string }>,
    existing: AnalyzedSignature | null,
    receiverType: string | undefined,
    addr: number,
  ): void {
    if (!receiverType?.includes("|") || prototypeArgs.length < 2) return;
    const receiverRegister = this.getCallConventionRegs(addr)?.args?.[1];
    const oldArgs = Array.isArray(existing?.args) ? existing.args : [];
    const oldReceiver = receiverRegister
      ? oldArgs.find((arg) => this.sameABIRegister(arg?.cc, receiverRegister))
      : oldArgs[1];
    const oldType = String(oldReceiver?.type || "").replace(/\s/g, "");
    if (!/(?:^|_)jclass\*?$/.test(oldType) && oldType !== "jclass") return;
    prototypeArgs[1] = {
      name: this.isAutoArgumentName(String(oldReceiver?.name || ""))
        ? "clazz"
        : String(oldReceiver?.name),
      type: "jclass",
    };
  }

  private isAutoArgumentName(name: string): boolean {
    return /^(?:arg(?:[0-9]+|_[0-9a-f]+h?)|a[0-9]+)$/i.test(name);
  }

  /**
   * Exported Java_* names do not encode a complete return type or, without an
   * overload suffix, all Java parameters.  Still restore the two mandatory
   * native ABI arguments and keep every recovered trailing argument.
   */
  private overlayJavaNativeBaseSignature(
    addr: number,
    existing: AnalyzedSignature | null,
    name: string,
  ): AnalyzedSignature {
    const oldArgs = Array.isArray(existing?.args) ? existing.args : [];
    const regs = this.getCallConventionRegs(addr)?.args || [];
    const mandatoryRegs = regs.slice(0, 2);
    const existingReceiver = regs[1]
      ? oldArgs.find((arg) => this.sameABIRegister(arg?.cc, regs[1]))
      : oldArgs[1];
    const existingReceiverType = String(existingReceiver?.type || "")
      .replace(/\s/g, "");
    const receiverType = /^(?:jclass|_jclass\*)$/.test(existingReceiverType)
      ? "jclass"
      : "jobject";
    const oldReceiverName = String(existingReceiver?.name || "");
    const receiverName = oldReceiverName &&
        !this.isAutoArgumentName(oldReceiverName)
      ? oldReceiverName
      : receiverType === "jclass"
      ? "clazz"
      : "receiver";
    const trailing = oldArgs.filter((arg) => {
      const name = String(arg?.name || "");
      const type = String(arg?.type || "").replace(/\s/g, "");
      if (
        name === "env" || /^(?:receiver|thiz|clazz)$/.test(name) ||
        type === "JNIEnv*"
      ) {
        return false;
      }
      return !mandatoryRegs.some((reg: string) =>
        this.sameABIRegister(arg?.cc, reg)
      );
    });
    const args: SignatureArgument[] = [
      { name: "env", type: "JNIEnv *", ...(regs[0] ? { cc: regs[0] } : {}) },
      {
        name: receiverName,
        type: receiverType,
        ...(regs[1] ? { cc: regs[1] } : {}),
      },
      ...trailing.map((old) => ({ ...old })),
    ];

    let ret = typeof existing?.ret === "string" ? existing.ret : null;
    // The legacy generic `jni_native` type claims void*, but an exported JNI
    // name carries no return descriptor.  Keep it explicitly unknown instead
    // of turning that placeholder into an authoritative pointer return.
    if (ret?.replace(/\s/g, "") === "void*") ret = null;
    return {
      ...(existing || {}),
      name,
      ret,
      argc: args.length,
      args,
    };
  }

  /** Compare common ABI width aliases without requiring a register profile. */
  private sameABIRegister(left: unknown, right: unknown): boolean {
    const key = (value: unknown): string => {
      const name = typeof value === "string" ? value.toLowerCase() : "";
      const arm = name.match(/^[xw](\d+)$/);
      if (arm) return `arm:${arm[1]}`;
      const x86: Record<string, string> = {
        al: "rax",
        ax: "rax",
        eax: "rax",
        dil: "rdi",
        di: "rdi",
        edi: "rdi",
        sil: "rsi",
        si: "rsi",
        esi: "rsi",
        dl: "rdx",
        dx: "rdx",
        edx: "rdx",
        cl: "rcx",
        cx: "rcx",
        ecx: "rcx",
        r8b: "r8",
        r8w: "r8",
        r8d: "r8",
        r9b: "r9",
        r9w: "r9",
        r9d: "r9",
      };
      return x86[name] ?? name;
    };
    return key(left) !== "" && key(left) === key(right);
  }

  /**
   * Class facts from the binary's runtime metadata via `icj` (Swift,
   * ObjC, C++). Entries for the same class are merged: language entries
   * carry field NAMES and TYPES (e.g. swift "count: Swift.Int"), while
   * the objc-lang duplicate carries field OFFSETS — together they name
   * `*(self + 0x10)` as a field access. Methods map name -> address.
   */
  getClassFacts(): CPlusPlusClassFact[] {
    if (this.cache.classFacts) return this.cache.classFacts;
    const loaded = this.loaderClassFacts();
    const byName = new Map(loaded);
    // aclj edits facts in place: give it copies, never the loader ones
    const owned = (key: string, fact: CPlusPlusClassFact) =>
      fact === loaded.get(key) ? copyClassFact(fact) : fact;

    // `aclj` is produced by RTTI/vtable recovery and supplies inheritance,
    // subobject offsets, and virtual slots. Older r2 versions can return an
    // empty/non-JSON response; the semantic `icj` facts remain usable.
    const runtime = this.cmdJson("aclj");
    for (const cls of Array.isArray(runtime) ? runtime : []) {
      const name = String(cls?.name || "");
      if (!name) continue;
      const key = name;
      const known = byName.get(key);
      const fact: CPlusPlusClassFact = known ? owned(key, known) : {
        name,
        lang: "c++",
        fields: [],
        methods: [],
        bases: [],
        vtables: [],
      };
      for (const base of cls?.bases || []) {
        if (typeof base?.name !== "string") continue;
        const offset = Number(base?.offset ?? 0);
        if (!fact.bases.some((item) => item.name === base.name)) {
          fact.bases.push({
            name: base.name,
            offset: Number.isFinite(offset) ? offset : 0,
          });
        }
      }
      for (const table of cls?.vtables || []) {
        const addr = Number(table?.addr);
        const offset = Number(table?.offset ?? 0);
        if (!Number.isFinite(addr)) continue;
        if (!fact.vtables.some((item) => item.addr === addr)) {
          fact.vtables.push({
            addr,
            offset: Number.isFinite(offset) ? offset : 0,
          });
        }
      }
      // Older aclj omits abstract bases with no concrete vtable entries.
      if (
        fact.vtables.length > 1 &&
        fact.vtables.some((table) =>
          !fact.bases.some((base) => base.offset === table.offset)
        )
      ) {
        const primary = fact.vtables.find((t) => t.offset === 0);
        if (primary && Number.isSafeInteger(primary.addr)) {
          const rows = this.cmdJson(`avrj @ 0x${primary.addr.toString(16)}`);
          const rtti = Array.isArray(rows) &&
            rows.find((row) =>
              row?.class_vtable === primary.addr && row.name === name &&
              row.type === "__vmi_class_type_info"
            );
          // A virtual base encodes a vtable displacement, not a byte offset.
          const bases = Array.isArray(rtti?.base_classes)
            ? rtti.base_classes
            : [];
          for (const descriptor of bases) {
            const flags = descriptor?.flags;
            if (
              !Number.isSafeInteger(flags) || flags < 0 ||
              ![0, 2].includes(flags % 256) ||
              !Number.isSafeInteger(descriptor.type_desc_addr)
            ) continue;
            const offset = Math.floor(flags / 256);
            if (
              !fact.vtables.some((t) => t.offset === offset) ||
              fact.bases.some((b) => b.offset === offset)
            ) continue;
            const symbol = this.firstSymbolAt(descriptor.type_desc_addr);
            const base = /^(?:typeinfo for )(.+)$/.exec(
              symbol?.demname || symbol?.realname || "",
            )?.[1];
            if (
              base && base !== name && !fact.bases.some((b) => b.name === base)
            ) {
              fact.bases.push({ name: base, offset });
            }
          }
        }
      }
      for (const method of cls?.methods || []) {
        const addr = Number(method?.addr);
        const vtableOffset = Number(method?.vtable_offset);
        const vtableAddr = Number(method?.vtable_addr);
        if (!Number.isFinite(addr)) continue;
        const table = Number.isFinite(vtableAddr)
          ? fact.vtables.find((item) => item.addr === vtableAddr)
          : undefined;
        // Thunks and shared implementations can occupy slots in several
        // vtables. Match the owning table as well as the code address so a
        // later secondary table cannot overwrite the primary-table slot.
        let semantic = fact.methods.find((item) =>
          item.addr === addr &&
          (!Number.isFinite(vtableAddr) || item.vtableAddr === undefined ||
            item.vtableAddr === vtableAddr)
        );
        if (!semantic) {
          const symbol = this.cPlusPlusSymbolAt(addr);
          const parsed = parseCPlusPlusSignature(
            symbol?.demname || symbol?.realname || method?.name,
            name,
          );
          semantic = {
            addr,
            signature: parsed?.signature || String(method?.name || "virtual"),
            name: parsed?.name || String(method?.name || "virtual"),
            qualifiedName: parsed?.qualifiedName ||
              `${name}::${String(method?.name || "virtual")}`,
            owner: name,
            parameterTypes: parsed?.parameterTypes || [],
            flags: this.stringFlags(symbol?.flags),
            rawName: symbol?.rawname,
            flagName: symbol?.flagname,
            isConstructor: parsed?.isConstructor || false,
            isDestructor: parsed?.isDestructor || false,
            isConst: parsed?.isConst || false,
            isStatic: false,
            isVirtual: true,
          };
          fact.methods.push(semantic);
        }
        semantic.isVirtual = true;
        if (Number.isFinite(vtableOffset)) {
          semantic.vtableOffset = vtableOffset;
        }
        if (Number.isFinite(vtableAddr)) {
          semantic.vtableAddr = vtableAddr;
          semantic.vtableBaseOffset = table?.offset ?? 0;
        }
      }
      byName.set(key, fact);
    }
    const facts = [...byName.values()];
    this.cache.classFacts = facts;
    return facts;
  }

  /**
   * Class facts of the loaded binary from `icj` alone, kept with the loader
   * tables: building them walked every method of a large dex per function.
   */
  private loaderClassFacts(): Map<string, CPlusPlusClassFact> {
    const binary = this.cache.binary;
    if (binary.classFacts) return binary.classFacts;
    const raw = this.cmdJson("icj");
    // Match an ObjC duplicate by basename only when a single Swift
    // declaration can own it. Nested enums frequently share a short name.
    const unique = new Map<string, string | undefined>();
    for (const cls of Array.isArray(raw) ? raw : []) {
      if (cls?.lang !== "swift" || typeof cls.classname !== "string") continue;
      const name = cls.classname;
      const short = name.split(".").pop()!;
      if (!unique.has(short)) unique.set(short, name);
      else if (unique.get(short) !== name) unique.set(short, undefined);
    }
    const byName = new Map<string, CPlusPlusClassFact>();
    // fields by name and methods by address of each fact: a class of a big
    // dex has a thousand methods, and searching its list for each was quadratic
    const fieldsOf = new Map<CPlusPlusClassFact, Map<string, any>>();
    const methodsOf = new Map<CPlusPlusClassFact, Map<number, any>>();
    for (const cls of Array.isArray(raw) ? raw : []) {
      const rawName = String(cls?.classname || "");
      if (!rawName) continue;
      const key = cls.lang === "objc"
        ? unique.get(rawName) ?? rawName
        : rawName;
      const fact: CPlusPlusClassFact = byName.get(key) ||
        {
          name: rawName,
          lang: cls?.lang,
          fields: [],
          methods: [],
          bases: [],
          vtables: [],
        };
      if (rawName.includes(".")) fact.name = rawName;
      if (cls?.lang && cls.lang !== "objc") fact.lang = cls.lang;
      if (
        cls.lang === "swift" && Number.isSafeInteger(cls.addr) && cls.addr > 0
      ) {
        fact.swiftDescriptor = fact.swiftDescriptor === undefined
          ? cls.addr
          : null;
      }
      if (
        cls.lang === "swift" && Array.isArray(cls.super) &&
        cls.super.length === 1 && typeof cls.super[0] === "string"
      ) {
        fact.swiftSuperclass = cls.super[0];
      }
      if (cls.lang === "swift" && Array.isArray(cls.attr)) {
        if (cls.attr.includes("struct")) fact.swiftKind = "struct";
        else if (cls.attr.includes("enum")) fact.swiftKind = "enum";
      }
      // Combining value descriptors by field name can invent a complete
      // struct layout or change enum tag order. Only classes bridge to ObjC.
      const swiftValue = fact.swiftKind !== undefined;
      const swiftEnum = fact.swiftKind === "enum";
      if (swiftValue && byName.has(key)) fact.swiftLayoutConflict = true;
      const javaClass = cls?.lang === "java" || cls?.lang === "kotlin";
      for (const f of cls?.fields || []) {
        if (typeof f?.name !== "string" || (f.name === "isa" && !swiftValue)) {
          continue;
        }
        let fields = fieldsOf.get(fact);
        if (!fields) fieldsOf.set(fact, fields = new Map());
        const existing = fields.get(f.name);
        if ((swiftValue && existing) || (swiftEnum && f.type === "?")) {
          fact.swiftLayoutConflict = true;
        }
        const entry: CPlusPlusClassFact["fields"][number] = existing ??
          { name: f.name };
        if (swiftEnum && Number.isSafeInteger(f.addr) && f.addr >= 0) {
          entry.swiftRecord = f.addr;
        }
        if (!existing) {
          fact.fields.push(entry);
          fields.set(f.name, entry);
        }
        if (typeof f.type === "string" && f.type !== "?") {
          entry.type = entry.type ?? f.type;
        }
        if (Number.isSafeInteger(f.offset) && f.offset >= 0) {
          if (entry.offset !== undefined && entry.offset !== f.offset) {
            fact.fieldLayoutConflict = true;
          }
          entry.offset ??= f.offset;
        }
      }
      if (swiftValue && fact.fields.length !== (cls.fields?.length ?? 0)) {
        fact.swiftLayoutConflict = true;
      }
      for (const m of cls?.methods || []) {
        if (typeof m?.name !== "string" || typeof m?.addr !== "number") {
          continue;
        }
        // dex names (Lpkg/Cls.method.name(desc)V) are no C++ signatures: the
        // parser split their descriptors into wrong parameter lists
        const parsed = javaClass
          ? undefined
          : parseCPlusPlusSignature(m.name, rawName);
        const flags = this.stringFlags(m.flags);
        const entry: CPlusPlusFunctionFact = {
          addr: m.addr,
          signature: parsed?.signature || m.name,
          name: parsed?.name || m.name,
          qualifiedName: parsed?.qualifiedName || `${rawName}::${m.name}`,
          returnType: parsed?.returnType,
          owner: rawName,
          parameterTypes: parsed?.parameterTypes || [],
          flags,
          rawName: typeof m.rawname === "string" ? m.rawname : undefined,
          flagName: typeof m.flag === "string" ? m.flag : undefined,
          isConstructor: parsed?.isConstructor || flags.includes("constructor"),
          isDestructor: parsed?.isDestructor ||
            flags.some((flag) => flag.includes("destructor")),
          isConst: parsed?.isConst || flags.includes("const"),
          isStatic: flags.includes("static"),
          isVirtual: cls.lang === "c++" && flags.includes("virtual"),
        };
        const relative = m.swiftRelativeSlot !== undefined;
        const slot = relative ? m.swiftRelativeSlot : m.swiftSlot;
        if (
          cls.lang === "swift" && Number.isSafeInteger(slot) &&
          slot >= (relative ? 0 : 1) && slot <= 0x7fffffff &&
          !(relative && m.swiftSlot !== undefined)
        ) {
          if (relative) entry.swiftRelativeSlot = slot;
          else entry.swiftSlot = slot;
          entry.isVirtual = true;
          if (typeof m.swiftOverride === "string" && m.swiftOverride) {
            entry.swiftOverride = m.swiftOverride;
          }
          // Several slots in the same class may share one implementation.
          // Merging by address would keep only the last slot and role.
          fact.methods.push(entry);
          continue;
        }
        let methods = methodsOf.get(fact);
        if (!methods) methodsOf.set(fact, methods = new Map());
        const existing = methods.get(m.addr);
        if (existing && (cls.lang !== "c++" || sameMethod(existing, entry))) {
          Object.assign(existing, entry);
        } else {
          fact.methods.push(entry);
          methods.set(m.addr, entry);
        }
      }
      byName.set(key, fact);
    }
    binary.classFacts = byName;
    return byName;
  }

  /** Exact demangler/RTTI-backed C++ function fact at a code address. */
  getCPlusPlusFunctionAt(addr: number): CPlusPlusFunctionFact | undefined {
    if (!isAddress(addr)) return undefined;
    const methods = this.cPlusPlusMethods();
    return methods.has(addr)
      ? methods.get(addr)
      : this.cPlusPlusSymbolFunctionAt(addr);
  }

  /** The C++ function of the symbol at `addr`, without parsing them all. */
  private cPlusPlusSymbolFunctionAt(
    addr: number,
  ): CPlusPlusFunctionFact | undefined {
    const binary = this.cache.binary;
    if (binary.cPlusPlusSymbolFunctions) {
      return binary.cPlusPlusSymbolFunctions.get(addr);
    }
    const cache = binary.cPlusPlusFunctionAt ??= new Map();
    if (!cache.has(addr)) {
      const symbol = this.cPlusPlusSymbolAt(addr);
      cache.set(
        addr,
        symbol ? this.cPlusPlusSymbolFunction(addr, symbol) : undefined,
      );
    }
    return cache.get(addr);
  }

  private *classCppMethods() {
    for (const cls of this.getClassFacts()) {
      if (cls.lang === "c++") yield* cls.methods;
    }
  }

  /** A shared implementation blocks symbol fallback even without a unique method. */
  private cPlusPlusMethods(): Map<number, CPlusPlusFunctionFact | undefined> {
    if (!this.cache.cPlusPlusFunctions) {
      const functions = new Map<number, CPlusPlusFunctionFact | undefined>();
      for (const method of this.classCppMethods()) {
        const prior = functions.get(method.addr);
        if (!functions.has(method.addr)) functions.set(method.addr, method);
        else if (prior && !sameMethod(prior, method)) {
          functions.set(method.addr, undefined);
        }
      }
      this.cache.cPlusPlusFunctions = functions;
    }
    return this.cache.cPlusPlusFunctions;
  }

  /**
   * Functions parsed from demangled C++ symbols: loader facts, kept with the
   * binary since parsing every signature per call cost a third of a second.
   */
  private cPlusPlusSymbolFunctions(): Map<number, CPlusPlusFunctionFact> {
    const binary = this.cache.binary;
    if (binary.cPlusPlusSymbolFunctions) {
      return binary.cPlusPlusSymbolFunctions;
    }
    const functions = new Map<number, CPlusPlusFunctionFact>();
    for (const [symbolAddr, symbol] of this.cPlusPlusSymbols()) {
      const fact = this.cPlusPlusSymbolFunction(symbolAddr, symbol);
      if (fact) functions.set(symbolAddr, fact);
    }
    return binary.cPlusPlusSymbolFunctions = functions;
  }

  private cPlusPlusSymbolFunction(
    addr: number,
    symbol: LoaderSymbol,
  ): CPlusPlusFunctionFact | undefined {
    const parsed = parseCPlusPlusSignature(
      symbol.demname || symbol.realname,
      symbol.classname,
    );
    if (!parsed) return undefined;
    const flags = this.stringFlags(symbol?.flags);
    return {
      addr,
      ...parsed,
      flags,
      rawName: symbol.rawname,
      flagName: symbol.flagname,
      isConstructor: parsed.isConstructor || flags.includes("constructor"),
      isDestructor: parsed.isDestructor ||
        flags.some((flag) => flag.includes("destructor")),
      isStatic: flags.includes("static"),
      isVirtual: flags.includes("virtual"),
    };
  }

  /** Lookup keys of a C++ function, in the order the first one wins. */
  private cPlusPlusKeys(method: CPlusPlusFunctionFact): string[] {
    return [
      method.qualifiedName,
      method.signature,
      method.flagName,
      method.rawName,
    ].flatMap((candidate) =>
      typeof candidate === "string" ? [this.cPlusPlusLookupKey(candidate)] : []
    );
  }

  findCPlusPlusFunction(name: string): CPlusPlusFunctionFact | undefined {
    const methods = this.cPlusPlusMethods();
    if (!this.cache.cPlusPlusFunctionsByName) {
      const byName = new Map<string, CPlusPlusFunctionFact>();
      for (const method of this.classCppMethods()) {
        for (const key of this.cPlusPlusKeys(method)) {
          if (!byName.has(key)) byName.set(key, method);
        }
      }
      this.cache.cPlusPlusFunctionsByName = byName;
    }
    const binary = this.cache.binary;
    if (!binary.cPlusPlusSymbolFunctionsByName) {
      const byName = new Map<string, CPlusPlusFunctionFact[]>();
      for (const method of this.cPlusPlusSymbolFunctions().values()) {
        for (const key of this.cPlusPlusKeys(method)) {
          const list = byName.get(key);
          if (!list) byName.set(key, [method]);
          else if (list[list.length - 1] !== method) list.push(method);
        }
      }
      binary.cPlusPlusSymbolFunctionsByName = byName;
    }
    const key = this.cPlusPlusLookupKey(name);
    // a class method owns its address and wins over any symbol
    return this.cache.cPlusPlusFunctionsByName.get(key) ??
      binary.cPlusPlusSymbolFunctionsByName.get(key)?.find((method) =>
        !methods.has(method.addr)
      );
  }

  private cPlusPlusLookupKey(name: string): string {
    const plain = name.replace(/^(?:sym\.imp\.|sym\.|dbg\.|imp\.)/, "");
    // Punctuation identifies overloaded operators. Removing it maps
    // operator==, operator= and operator!= to the same method.
    if (/\boperator\s*[^\w\s]/.test(plain)) {
      return plain.replace(/\s+/g, "");
    }
    return plain.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  }

  private symbolTable() {
    const cache = this.cache.binary;
    if (cache.symbols === undefined) {
      cache.symbols = symbolRows(this.cmdJson("isj"));
    }
    return cache.symbols;
  }

  private cPlusPlusSymbols(): Map<number, LoaderSymbol> {
    const cache = this.cache.binary;
    if (cache.cPlusPlusSymbols) return cache.cPlusPlusSymbols;
    const result = new Map<number, LoaderSymbol>();
    for (const symbol of this.symbolTable() ?? []) {
      if (!result.has(symbol.vaddr) && isCPlusPlusSymbol(symbol)) {
        result.set(symbol.vaddr, symbol);
      }
    }
    cache.cPlusPlusSymbols = result;
    return result;
  }

  /** The first C++ symbol at `addr`, read alone when it is the only one there. */
  private cPlusPlusSymbolAt(addr: number): LoaderSymbol | undefined {
    const binary = this.cache.binary;
    if (!binary.cPlusPlusSymbols) {
      const names = this.rawSymbolNamesAt(addr);
      if (names?.length === 0) return undefined;
      const first = names && this.firstSymbolAt(addr);
      if (first && isCPlusPlusSymbol(first)) return first;
      // Swift symbols, plain C symbols and the function-start symbols r2
      // adds after the named one never name a C++ function
      if (
        first &&
        names!.slice(1).every((name) =>
          isSwiftMangled(name) || /^func\.[0-9a-f]+$/.test(name) ||
          /^_+[^_Z]/.test(name)
        )
      ) return undefined;
    }
    return this.cPlusPlusSymbols().get(addr);
  }

  /**
   * The loader symbols as `{vaddr, size, name}` rows with the raw names:
   * the text listing without demangling costs a fraction of `isj`, which
   * demangles and names every symbol (seconds on a large Swift binary).
   * Mach-O and ELF list no library before the name; other formats (and
   * hosts without the text listing) read `isj`.
   */
  private loaderSymbols(): AddressedSymbol[] {
    const binary = this.cache.binary;
    if (binary.rawSymbols === undefined) {
      binary.rawSymbols = null;
      const bintype = String(this.cmdJson("ij")?.bin?.bintype || "");
      if (bintype === "mach0" || bintype === "elf") {
        const rows: { vaddr: number; size: number; name: string }[] = [];
        for (
          const line of this.query("isq @e:bin.demangle=false").split("\n")
        ) {
          const a = line.indexOf(" ");
          const b = a < 0 ? -1 : line.indexOf(" ", a + 1);
          if (b < 0) continue;
          const vaddr = Number(line.slice(0, a));
          const size = Number(line.slice(a + 1, b));
          if (!isAddress(vaddr) || !isAddress(size)) {
            continue;
          }
          rows.push({ vaddr, size, name: line.slice(b + 1) });
        }
        if (rows.length) binary.rawSymbols = rows;
      }
    }
    return binary.rawSymbols ?? this.symbolTable() ?? [];
  }

  /**
   * The raw names of the symbols starting at `addr`, in table order, or
   * undefined when a sized symbol could cover it from below.
   */
  private rawSymbolNamesAt(addr: number): string[] | undefined {
    const binary = this.cache.binary;
    this.loaderSymbols();
    const rows = binary.rawSymbols;
    if (!rows) return undefined;
    if (!binary.rawSymbolIndex) {
      const first = new Map<number, number>();
      const last = new Map<number, number>();
      const next = new Int32Array(rows.length).fill(-1);
      rows.forEach((row, index) => {
        const tail = last.get(row.vaddr);
        if (tail === undefined) first.set(row.vaddr, index);
        else next[tail] = index;
        last.set(row.vaddr, index);
        if (row.size > 0) binary.rawSymbolsSized = true;
      });
      binary.rawSymbolIndex = { first, next };
    }
    if (binary.rawSymbolsSized) return undefined;
    const names: string[] = [];
    const { first, next } = binary.rawSymbolIndex;
    for (let i = first.get(addr) ?? -1; i >= 0; i = next[i]) {
      names.push(rows[i].name);
    }
    return names;
  }

  /** A point query may return a covering symbol. Keep it for object extents. */
  private symbolAt(addr: number): LoaderSymbol | undefined {
    if (!isAddress(addr)) return;
    const at = this.cache.binary.symbolAt ??= new Map();
    if (!at.has(addr)) {
      const result: unknown = this.cmdJson(`isj. @ 0x${addr.toString(16)}`);
      const row = Array.isArray(result) && result.length === 1
        ? result[0]
        : result;
      at.set(addr, isLoaderSymbol(row) ? row : undefined);
    }
    return at.get(addr);
  }

  private firstSymbolAt(addr: number) {
    const row = this.symbolAt(addr);
    return row?.vaddr === addr ? row : undefined;
  }

  private stringFlags(value: unknown): string[] {
    // Both icj and isj can pack several attributes into one array element.
    const raw = Array.isArray(value) ? value : [value];
    return raw.flatMap((flag) =>
      typeof flag === "string" ? flag.toLowerCase().split(/[,\s]+/) : []
    ).filter(Boolean);
  }

  /**
   * Per-function calling-convention registers via `afcrj @ addr`: the
   * return register and argument registers of the convention r2 assigned
   * to THIS function (not the global drpj A0..A7 aliases).
   */
  getCallConventionRegs(
    addr: number,
  ): FunctionConvention | null {
    if (!isAddress(addr)) return null;
    const cache = this.cache.ccRegsCache;
    if (cache.has(addr)) return cache.get(addr);

    const go = this.getGoFunctionAt(addr);
    if (go && go.abi !== "abi0" && !/\.abi0$/.test(go.name)) {
      const bin = this.cmdJson("ij")?.bin;
      const convention = goRegisterConvention(bin?.arch, Number(bin?.bits));
      if (convention) {
        cache.set(addr, convention);
        return convention;
      }
    }
    const info = this.getFunctionAt(addr);
    const dynamic = info?.addr === addr && isDynamicConvention(info.callconv);
    const name = !dynamic && info?.addr === addr && info.callconv !== "unknown"
      ? info.callconv
      : undefined;
    const shared = this.cache.namedConventionJson;
    let cc;
    if (name && shared.has(name)) {
      cc = shared.get(name);
    } else {
      cc = this.cmdJson(
        `${dynamic ? "afchj" : "afcrj"} @ 0x${addr.toString(16)}`,
      );
      // afcrj reads the named convention database. Receiver overlays below
      // remain per-function, and afchj's prototype-dependent slots never share.
      if (name) shared.set(name, cc);
    }
    const result: FunctionConvention | null = cc && Array.isArray(cc.args)
      ? {
        ret: typeof cc.ret === "string" ? cc.ret : undefined,
        args: cc.args.filter((a: unknown) => typeof a === "string"),
        self: typeof cc.self === "string" ? cc.self : cc.roles?.T,
        error: typeof cc.error === "string" ? cc.error : cc.roles?.E,
        rets: cc.rets,
        fprets: cc.fprets,
        roles: cc.roles,
        argHomes: cc.arg_homes,
        registerVarargs: dynamic
          ? undefined
          : this.conventions().registerVarargs(name),
      }
      : null;
    // r2 does not auto-assign the swift convention: for methods of a
    // swift binary's classes, self travels in cc.swift.self (x20 on
    // arm64) in ADDITION to the normal argument registers, and the
    // typed-throws error pointer in cc.swift.error (x21). The sdb key is
    // `cc.swift.self` inside the anal/cc namespace, not `swift.self`.
    if (result && this.isSwiftMethod(addr)) {
      const self = this.getSwiftSelfRegister();
      if (self && !result.self) result.self = self;
      const error = this.query("k anal/cc/cc.swift.error").trim();
      if (error && !result.error) result.error = error;
    }
    this.cache.ccRegsCache.set(addr, result);
    return result;
  }

  getSwiftSelfRegister(): string {
    return this.cache.swiftSelfRegister ??= this.query(
      "k anal/cc/cc.swift.self",
    ).trim();
  }

  /** Profiles such as CIL have no SN role. Querying an absent alias logs
   * an error in radare2, so use the cached register profile instead.
   */
  getSyscallNumberRegister(): string | undefined {
    return this.getRegisterProfile()?.alias_info?.find((a) =>
      a.role_str === "SN"
    )?.reg;
  }

  getSyscallArgRegisters(): string[] {
    return this.getSyscallConvention().argRegisters;
  }

  /** Honor an explicit system convention before choosing a syscall ABI. */
  getSyscallConvention(): SyscallConvention {
    if (this.cache.syscallConvention) return this.cache.syscallConvention;
    const all = this.cmdJson("tccj") ?? {};
    const configured = this.query("e anal.syscc").trim();
    const name = configured ||
      Object.keys(all).find((name) => /syscall$/i.test(name));
    const cc = name ? all[name] : undefined;
    const bits = Number(this.query("e asm.bits").trim());
    const os = this.query("e asm.os").trim();
    const argRegisters = Array.isArray(cc?.args)
      ? cc.args.filter((arg: unknown) => typeof arg === "string")
      : [];
    const result: SyscallConvention = {
      argRegisters,
      returnRegister: typeof cc?.ret === "string"
        ? cc.ret
        : this.query("arn R0").trim() || undefined,
      bits,
      os,
    };
    if (cc && name) {
      result.errorRegister = typeof cc.error === "string"
        ? cc.error
        : undefined;
      const store = this.conventions();
      result.clobberedRegisters = store.clobbered(name);
      const offset = Number(store.get(name, "shadow") ?? 0);
      const register = cc.argn ? this.query("arn SP").trim() : "";
      if (
        store.get(name, "argn") === "stack" && register &&
        Number.isSafeInteger(offset) &&
        offset >= 0 && [32, 64].includes(bits)
      ) {
        result.stack = { register, offset, stride: bits / 8 };
      }
    }
    return this.cache.syscallConvention = result;
  }

  /** Load the active OS/architecture table once, without reading registers or memory. */
  getSyscallInfo(num: number): SyscallInfo | undefined {
    if (!Number.isSafeInteger(num) || num < 0) return undefined;
    if (!this.cache.syscallInfoCache) {
      this.cache.syscallInfoCache = new Map();
      const rows = this.cmdJson("asj");
      for (const row of Array.isArray(rows) ? rows : []) {
        if (
          typeof row?.name !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name) ||
          !Number.isSafeInteger(row.num) || row.num < 0 ||
          !Number.isSafeInteger(row.args) || row.args < 0 || row.args > 8
        ) continue;
        const [formats, ...argumentNames] = typeof row.sargs === "string"
          ? row.sargs.trim().split(/\s+/)
          : [];
        this.cache.syscallInfoCache.set(row.num, {
          name: row.name,
          argCount: row.args,
          formats,
          argumentNames,
        });
      }
    }
    return this.cache.syscallInfoCache.get(num);
  }

  private isSwiftMethod(addr: number): boolean {
    if (this.getBinLang() !== "swift") return false;
    // the loader classes keep their method set with the binary; only facts
    // the analysis made or copied are walked per call
    const loaded = this.loaderClassFacts();
    const binary = this.cache.binary;
    binary.classMethodAddrs ??= new Set(
      [...loaded.values()].flatMap((cls) => cls.methods.map((m) => m.addr)),
    );
    if (binary.classMethodAddrs.has(addr)) return true;
    const own = new Set(loaded.values());
    this.cache.classMethodAddrs ??= new Set(
      this.getClassFacts().filter((cls) => !own.has(cls))
        .flatMap((cls) => cls.methods.map((m) => m.addr)),
    );
    return this.cache.classMethodAddrs.has(addr);
  }

  /**
   * Fetch r2's static ESIL access facts for a function via `aeafj @ addr`.
   * The `I` list holds registers read before being written (function inputs).
   */
  getEsilFunctionAccess(addr: number): EsilFunctionAccess | null {
    if (!isAddress(addr)) return null;
    const cache = this.cache.esilAccessCache;
    const cached = cache.get(addr);
    if (cached !== undefined) return cached;

    this.log.info(`Fetching ESIL access facts @0x${addr.toString(16)}: aeafj`);
    const out: unknown = this.cmdJson(`aeafj @ 0x${addr.toString(16)}`);
    const registers = (
      value: unknown,
    ): value is readonly string[] | undefined =>
      value === undefined ||
      Array.isArray(value) &&
        value.every((r: unknown) => typeof r === "string");
    const result = out && typeof out === "object" && !Array.isArray(out) &&
        (!("I" in out) || registers(out.I)) &&
        (!("W" in out) || registers(out.W)) &&
        (!("R" in out) || registers(out.R)) &&
        (!("N" in out) || registers(out.N))
      ? out as EsilFunctionAccess
      : null;
    cache.set(addr, result);
    return result;
  }

  /** Fetch a callee's prototype via `afcfj <name>` (calling-convention view). */
  getCallableSignature(
    name: string,
    address?: number,
  ): AnalyzedSignature | null {
    if (!name && (address === undefined || !isAddress(address))) return null;
    const summary = address === undefined
      ? undefined
      : this.getFunctionSummary(address);
    if (summary?.allocationWrapper) {
      return {
        name: name || summary.name,
        return: allocationSignature.ret,
        args: allocationSignature.args,
      };
    }
    const forward = summary?.forwardTarget;
    if (forward) {
      if (forward.address !== undefined) {
        return this.getCallableSignature(forward.name, forward.address);
      }
      const declared = callableSignature(this.getFunctionType(forward.name));
      if (declared || forward.name !== name) return declared;
      // A PLT entry has no argument reads of its own. Use the same
      // image's definition as arity evidence, keeping the call interposable.
      if (
        summary?.name === "sym.plt." + name &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      ) {
        const symbol = "sym." + name;
        const at = this.resolveAddress(symbol);
        const body = at && at !== address ? this.getFunctionAt(at) : undefined;
        if (
          body && body.addr === at && body.name === symbol &&
          !body.attributes?.thunk && !body.attributes?.variadic &&
          body.callconv === this.getFunctionAt(summary.address)?.callconv
        ) {
          const prototype = this.rawFunctionSignature(body.addr);
          if (prototype?.args?.length) return callableSignature(prototype);
        }
      }
      return null;
    }
    if (address !== undefined) {
      const swift = swiftCallableSignature(
        name,
        this.getMangledName(address),
      );
      if (swift) return swift;
    }
    this.cache.bpfBinary ??= /^(?:s?bpf)$/.test(
      String(this.cmdJson("ij")?.bin?.arch),
    );
    if (this.cache.bpfBinary) {
      const solana = solanaLogSignature(name);
      if (solana) return solana;
    }
    const go = this.cache.goFunctions?.size
      ? goRuntimePrototype(name)
      : undefined;
    if (go) return { name, ...go, return: go.ret };
    if (address !== undefined) {
      const candidate = this.getGoSignature(address);
      const source =
        candidate && (goHasAggregate(candidate) || candidate.results.some((t) =>
            t.name === "bool"
          ))
          ? candidate
          : undefined;
      const registers = source
        ? this.getCallConventionRegs(address)?.args
        : undefined;
      if (source && registers && goRegisterLayout(source, registers.length)) {
        const args = source.parameters.flatMap((p) =>
          goSlots(p.type)!
        ).map((
          slot,
          i,
        ) => ({ name: `arg${i + 1}`, type: goTypeInfo(slot.type).name }));
        const first = source.results.flatMap((t) => goSlots(t)!)[0];
        return {
          name,
          args,
          return: first ? goTypeInfo(first.type).name : "void",
          goSignature: source,
        };
      }
    }
    const goFunction = address === undefined
      ? undefined
      : this.getGoFunctionAt(address);
    if (
      address !== undefined && goFunction && goFunction.abi !== "abi0" &&
      !/\.abi0$/.test(goFunction.name)
    ) {
      const key = `go:${address}`;
      if (this.cache.callableSigCache.has(key)) {
        return this.cache.callableSigCache.get(key) ?? null;
      }
      // Install a recursion guard before querying the callee's CFG.
      this.cache.callableSigCache.set(key, null);
      const convention = this.getCallConventionRegs(address);
      if (convention?.args.length) {
        try {
          const arch = ArchModel.fromRadare2(this).forFunction(convention);
          const cfg = recoverGoControlFlow(
            new CFGNormalizer(this).normalize(this.getFunctionCFG(address)),
            address,
            (a) => this.getGoFunctionAt(a),
          );
          const inputs = registerInputs(cfg, address, arch, (op) => {
            if (op.jump === undefined) return [];
            const target = this.getGoFunctionAt(op.jump);
            if (!target || target.abi === "abi0") return [];
            const signature = this.getCallableSignature(target.name, op.jump);
            return Array.isArray(signature?.args)
              ? convention.args.slice(0, signature.args.length)
              : [];
          });
          const registers = inputRegisterPrefix(convention.args, inputs);
          const signature = this.getFunctionSignature(address);
          const result = {
            name: goFunction.name,
            return: signature?.ret ??
              (goReturnsVoid(cfg, address, arch, (a) => this.getGoFunctionAt(a))
                ? "void"
                : "int64_t"),
            args: registers.map((_, i) => ({
              name: `arg${i + 1}`,
              type: "int64_t",
            })),
          };
          this.cache.callableSigCache.set(key, result);
          return result;
        } catch (error) {
          this.log.debug(`Go callee facts unavailable: ${error}`);
        }
      }
    }
    const rust = this.rustFunctionType(name);
    if (rust) return { ...rust, return: rust.ret };
    const csharp = parseCSharpMethodSignature(name);
    if (csharp) {
      return {
        name: csharp.raw,
        return: csharp.isConstructor ? csharp.owner : csharp.returnType,
        args: [
          ...(csharp.isInstance && !csharp.isConstructor
            ? [{ name: "this", type: csharp.owner }]
            : []),
          ...csharp.parameters.map((parameter, index) => ({
            name: parameter.name || `arg${index}`,
            type: parameter.type,
          })),
        ],
      };
    }
    const cache = this.cache.callableSigCache;
    const key = address === undefined ? name : `${address}:${name}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    // A demangled template or operator is not a command token. In
    // particular, >> redirects the entire pending pdql output.
    const query = /^[\w.:]+$/.test(name)
      ? `afcfj ${name}`
      : address !== undefined && isAddress(address)
      ? `afcfj @ 0x${address.toString(16)}`
      : undefined;
    const out: unknown = query ? this.cmdJson(query) : undefined;
    let result = Array.isArray(out) ? callableSignature(out[0]) : null;
    if (/^(?:c\+\+|cpp|cxx)$/i.test(this.getBinLang())) {
      const cpp = address === undefined
        ? this.findCPlusPlusFunction(name)
        : this.getCPlusPlusFunctionAt(address);
      // Ordinary scoped names can denote static or instance functions. Do
      // not impose an arity until the implicit receiver slot is established.
      if (
        cpp && (!cpp.owner || cpp.isStatic || cpp.isConstructor ||
          cpp.isDestructor || cpp.isConst || cpp.isVirtual ||
          streamMemberOwner(cpp) ||
          (result?.args?.length ?? 0) > cpp.parameterTypes.length)
      ) {
        const signature = this.overlayCPlusPlusFunctionSignature(cpp.addr, {
          ret: result?.return ?? null,
          args: result?.args ?? [],
        }, false);
        result = {
          ...result,
          name: cpp.qualifiedName,
          return: signature?.ret,
          args: signature?.args,
        };
      }
    }
    if (this.cache.bpfBinary && !result?.return) {
      result = this.bpfCallableSignature(name) ?? result;
    }
    if (!result && name.startsWith("sym.imp.")) {
      result = callableSignature(this.lookupFunctionTypeByName(name));
    }
    cache.set(key, result);
    return result;
  }

  /** Local BPF calls pass only the incoming GPR values the callee reads. */
  private bpfCallableSignature(name: string): AnalyzedSignature | undefined {
    if (
      !/^(?:sym\.)?[A-Za-z_][A-Za-z0-9_.$]*$/.test(name) || /\bimp\./.test(name)
    ) return undefined;
    const addr = this.resolveAddress(name);
    if (addr === null) return undefined;
    const rows = this.functionInfoAt(addr);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (row?.addr !== addr || !(row.size > 0)) return undefined;
    const inputs = this.getEsilFunctionAccess(addr)?.I;
    const registers = this.getCallConventionRegs(addr)?.args;
    if (!inputs || !registers?.length) return undefined;
    const last = registers.reduce(
      (last, register, index) => inputs.includes(register) ? index : last,
      -1,
    );
    return {
      name: rustSymbolName(name),
      return: "uint64_t",
      // Unlike an afcfj guess, the last incoming argument register read
      // by the local callee bounds the operands at its call sites.
      reflowExactSignature: true,
      args: registers.slice(0, last + 1).map((_, index) => ({
        name: `arg${index + 1}`,
        type: "uint64_t",
      })),
    };
  }

  /** Base-type table from the r2 type DB (`tj`): type name -> size in bits. */
  getBaseTypeSizes(): Map<string, number> {
    if (this.cache.baseTypeSizes) return this.cache.baseTypeSizes;
    this.log.info("Fetching base types: tj");
    const sizes = new Map<string, number>();
    const out = this.cmdJson("tj");
    const types = Array.isArray(out?.types) ? out.types : [];
    for (const t of types) {
      if (t && typeof t.type === "string" && typeof t.size === "number") {
        if (Number.isSafeInteger(t.size) && t.size > 0) {
          sizes.set(t.type, t.size);
        }
      }
    }
    this.cache.baseTypeSizes = sizes;
    return sizes;
  }

  /** afvrg/afvrs take r2's numeric register index, unlike afvr.
   * Match r_reg_reindex's stable ordering on concrete profile rows. */
  registerIndices(): ReadonlyMap<string, number> {
    const profile = this.cmdJson("arpj");
    const rows: unknown = profile?.reg_info;
    if (
      !Array.isArray(rows) || profile?.vbanks?.length ||
      !rows.every((r) =>
        typeof r?.name === "string" && Number.isSafeInteger(r.offset) &&
        isAddress(r.size)
      )
    ) return new Map();
    const sorted = rows.slice().sort((a, b) =>
      (a.offset - b.offset) * 16 + a.size - b.size
    );
    return new Map(sorted.map((row, index) => [row.name, index]));
  }

  /** Fetch register profile (`drpj` JSON). */
  getRegisterProfile(): RegisterRows | undefined {
    const cache = this.cache.binary;
    if (cache.registerRows === undefined) {
      cache.registerRows = registerRows(this.cmdJson("drpj")) ?? null;
    }
    const profile = cache.registerRows;
    if (!profile || !this.isDartArm64(profile)) return profile ?? undefined;
    // Dart frames use x15, while native transitions retain sp.
    return cache.dartRegisterProfile ??= {
      ...profile,
      alias_info: profile.alias_info.map((alias) =>
        alias.role_str === "SP" ? { ...alias, reg: "x15" } : alias
      ),
    };
  }

  private isDartArm64(profile: RegisterRows): boolean {
    const sp = profile.alias_info.find((a) => a.role_str === "SP");
    if (sp?.reg !== "sp" || !profile.reg_info.some((r) => r.name === "x15")) {
      return false;
    }
    try {
      return this.isDartSnapshot();
    } catch {
      return false;
    }
  }

  /**
   * Whether the binary is a Dart AOT snapshot, i.e. r2flutter recovered its
   * functions. Dart runtime semantics then apply whatever the output language.
   */
  isDartSnapshot(): boolean {
    if (
      (this.settings?.language ??
        GlobalConfig.getString("lang")?.toLowerCase()) === "dart"
    ) {
      return true;
    }
    this.getDartFunction(0);
    return (this.cache.dartFunctions?.size ?? 0) > 0;
  }

  /** Read live analysis facts, never arbitrary mutable emulator registers. */
  getExternalFacts(): ExternalFacts {
    if (this.externalFacts) return this.externalFacts;
    const facts = this.configurationFacts();
    const path = this.settings
      ? this.settings.facts
      : GlobalConfig.getString("analysis.facts");
    if (path) {
      try {
        const info = this.cmdJson("ij");
        const bin = info?.bin;
        const sections = this.cmdJson("iSj");
        const document = readFactDocument(
          this.readTextFile(path),
          this.registerModel(this.getRegisterProfile()),
          {
            file: info?.core?.file,
            base: bin?.baddr,
            cpu: bin?.cpu,
            bits: bin?.bits,
            mapped: (addr) =>
              Array.isArray(sections) &&
              sections.some((s) =>
                isReadRange(s.vaddr, s.vsize ?? s.size) && addr >= s.vaddr &&
                addr - s.vaddr < (s.vsize ?? s.size)
              ),
          },
        );
        facts.entries.push(...document.entries);
        facts.samples = document.samples;
        facts.memory = document.memory;
        facts.errors = document.errors;
      } catch {
        facts.errors.push("/* reflow: cannot read analysis.facts */");
      }
    }
    if (this.settings) this.externalFacts = facts;
    return facts;
  }

  private configurationFacts(): ExternalFacts {
    // Text retains all 64 bits; JSON numbers would round large pointer values.
    // Listing the namespace also tolerates versions without anal.gp2.
    const config = new Map<string, string>();
    for (const line of this.query("e anal.").split("\n")) {
      const match = line.match(/^\s*(anal\.[\w.]+)\s*=\s*(.*?)\s*$/);
      if (match) config.set(match[1], match[2]);
    }
    const profile = this.getRegisterProfile();
    const arch = this.registerModel(profile);
    const sizes = arch.getRegisterSizes();
    const values = new Map<string, ExternalFacts["entries"][number]>();
    const parse = (text: string | undefined): bigint | undefined => {
      if (!text || !/^(?:0x[\da-f]+|\d+|-\d+)$/i.test(text)) return;
      return BigInt(text);
    };
    for (const name of (config.get("anal.roregs") ?? "").split(",")) {
      const register = name.trim();
      if (!/^[\w$]+$/.test(register) || !sizes.has(register)) continue;
      const value = parse(this.query(`ar ${register}`).trim());
      if (value !== undefined) {
        values.set(register, { register, value, source: "anal.roregs" });
      }
    }
    for (const [key, role] of [["anal.gp", "GP"], ["anal.gp2", "GP2"]]) {
      const value = parse(config.get(key));
      // Zero is r2's default for an unspecified global pointer. An explicitly
      // readonly zero-valued register is still supplied by anal.roregs above.
      if (value === undefined || value === 0n) continue;
      const register = (key === "anal.gp" ? config.get("anal.gpseed") : "") ||
        profile?.alias_info?.find((alias) => alias.role_str === role)
          ?.reg ||
        (key === "anal.gp" ? "gp" : "gp2");
      if (sizes.has(register)) {
        values.set(register, { register, value, source: key });
      }
    }
    const entries = [...values.values()];
    for (const entry of entries) {
      entry.value = BigInt.asUintN(sizes.get(entry.register)!, entry.value);
    }
    return { entries, errors: [] };
  }

  getFixedRegisterValues(): ReadonlyMap<string, bigint> {
    const views = entryViews(
      this.registerModel(this.getRegisterProfile()),
      this.getExternalFacts().entries,
    );
    return new Map([...views].map(([name, view]) => [name, view.value]));
  }

  getAnalysisHints(): ReadonlyMap<number, AnalysisHint> {
    if (this.cache.hints) return this.cache.hints;
    const hints = new Map<number, AnalysisHint>();
    this.cache.hints = hints;
    try {
      const rows: unknown = this.cmdJson("ahj");
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (!isAddress(row?.addr)) continue;
          const hint: AnalysisHint = {};
          if (
            typeof row.enum === "string" && /^[A-Za-z_]\w*$/.test(row.enum) &&
            (row.nword === undefined || isAddress(row.nword))
          ) {
            hint.enum = row.enum;
            hint.nword = row.nword ?? 0;
          }
          if (Number.isSafeInteger(row.ret)) hint.ret = row.ret;
          if (isAddress(row.stackframe)) hint.stackframe = row.stackframe;
          if (
            hint.enum || hint.ret !== undefined || hint.stackframe !== undefined
          ) hints.set(row.addr, hint);
        }
      }
    } catch (e) {
      this.log.debug(`ahj unavailable: ${e}`);
    }
    return hints;
  }

  getVariableAccesses(addr: number): ReadonlyMap<number, VariableAccess> {
    if (!isAddress(addr)) return new Map();
    const cached = this.cache.variableAccesses.get(addr);
    if (cached) return cached;
    const sites = new Map<number, VariableAccess>();
    this.cache.variableAccesses.set(addr, sites);
    const names = new Set(this.getFunctionVars(addr).map((v) => v?.name));
    if (!names.size) return sites;
    for (const source of ["afvxj", "axvj"] as const) {
      let table;
      try {
        table = this.cmdJson(`${source} @ 0x${addr.toString(16)}`);
      } catch (e) {
        this.log.debug(`${source} unavailable: ${e}`);
      }
      if (!Array.isArray(table?.reads) || !Array.isArray(table?.writes)) {
        continue;
      }
      for (const mode of ["reads", "writes"] as const) {
        for (const row of table[mode]) {
          if (
            typeof row?.name !== "string" || !names.has(row.name) ||
            !Array.isArray(row.addrs)
          ) continue;
          for (const at of row.addrs) {
            if (!isAddress(at)) continue;
            const site: VariableAccess = sites.get(at) ??
              { source, reads: [], writes: [] };
            if (!site[mode].includes(row.name)) site[mode].push(row.name);
            sites.set(at, site);
          }
        }
      }
      break;
    }
    return sites;
  }

  /** Fetch function variables & types (`afvj @ addr` JSON). */
  getFunctionVars(addr: number): FunctionVariableInfo[] {
    if (!isAddress(addr)) return [];
    const cache = this.cache.functionVars;
    if (cache.has(addr)) return cache.get(addr)!;
    this.log.info(`Fetching vars for function @0x${addr.toString(16)}: afvj`);
    const v = this.cmdJson(`afvj @ 0x${addr.toString(16)}`);
    const vars = Array.isArray(v)
      ? v
      : [v?.reg, v?.sp, v?.bp].flatMap((items) =>
        Array.isArray(items) ? items : []
      );
    const locals = this.cache.binary.exported.get(addr)?.locals;
    const result = locals
      ? vars.map((v: FunctionVariableInfo) => {
        const type = locals.get(v?.name);
        return type && sameCType(v?.type, type)
          ? { ...v, reflowInferredType: true }
          : v;
      })
      : vars;
    cache.set(addr, result);
    return result;
  }

  /** Parsed type sizes shared by all consumers of this freshness interval. */
  getNamedTypeSizes(): ReadonlyMap<string, number> {
    return this.cache.namedTypeSizes ??= namedTypeSizesFrom(
      this.getBaseTypeSizes(),
      this.getStructLayouts(),
      this.getEnumsJson(),
    );
  }

  parseCType(type: unknown): TypeInfo | undefined {
    return typeInfoFromCType(type, this.getNamedTypeSizes());
  }

  getStructLayouts(): StructLayouts {
    return this.structMetadata().layouts;
  }

  /** Fetch all strings (`izj` JSON). */
  getStrings(): LoaderString[] {
    const cache = this.cache.binary;
    if (cache.strings) return cache.strings;
    const rows: unknown = this.cmdJson("izj");
    return cache.strings = Array.isArray(rows)
      ? rows.filter((row) =>
        isAddress(row?.vaddr) && typeof row.string === "string" &&
        (row.size === undefined || isAddress(row.size)) &&
        (row.length === undefined || isAddress(row.length))
      )
      : [];
  }

  /**
   * The string a `str.*` name stands for, as the last string table entry
   * either named so by its address (getNameAt) or whose r2-style symbol
   * spells the name. Resolving the name to its flag replaces asking for the
   * name of every string, thousands of commands on a large binary.
   */
  getStringByName(sym: string): string | undefined {
    const cache = this.cache.stringByName;
    if (cache.has(sym)) return cache.get(sym);
    const strings = this.getStrings();
    const binary = this.cache.binary;
    const symbols = binary.stringSymbols ??= new Map();
    if (!symbols.size && strings.length) {
      strings.forEach((entry, index) =>
        symbols.set(stringSymbolFor(entry.string), index)
      );
    }
    let best = symbols.get(sym) ?? -1;
    // ?v evaluates the name; the getNameAt check rejects any other reading
    if (/^[^\s;|~@<>`"'!#]+$/.test(sym)) {
      const addr = Number(this.query(`?v ${sym}`).trim());
      if (isAddress(addr) && addr > 0 && this.getNameAt(addr) === sym) {
        best = Math.max(best, this.stringIndexes(addr).at(-1) ?? -1);
      }
    } else {
      // names that cannot reach ?v whole: ask for each name like before
      strings.forEach((entry, index) => {
        if (index > best && this.getNameAt(entry.vaddr) === sym) best = index;
      });
    }
    const result = best >= 0 ? strings[best].string : undefined;
    cache.set(sym, result);
    return result;
  }

  private stringIndexes(addr: number): readonly number[] {
    const binary = this.cache.binary;
    if (!binary.stringIndexAt) {
      const indexes = new Map<number, number[]>();
      this.getStrings().forEach(({ vaddr }, index) => {
        const at = indexes.get(vaddr);
        if (at) at.push(index);
        else indexes.set(vaddr, [index]);
      });
      binary.stringIndexAt = indexes;
    }
    return binary.stringIndexAt.get(addr) ?? [];
  }

  /** Get the string at a specific address (psj @ addr) or from cached strings. */
  getStringAt(
    addr: number,
    byteLength?: number,
  ): { string: string; offset?: number } | null {
    if (
      !isAddress(addr) || byteLength !== undefined &&
        (!Number.isSafeInteger(byteLength) || byteLength < 0)
    ) return null;
    // simple cache
    const cache = this.cache.stringCache;
    const cacheKey = `${addr}:${byteLength ?? "*"}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey)!;

    const save = (value: { string: string; offset?: number } | null) => {
      cache.set(cacheKey, value);
      return value;
    };
    // Packed strings can share a start address. A different length names
    // another operand, even when a terminator follows it.
    if (byteLength === 0) return save({ string: "" });
    if (byteLength !== undefined) {
      const strings = this.getStrings();
      const indexes = this.stringIndexes(addr);
      for (const index of indexes) {
        const entry = strings[index];
        if ((entry.size ?? entry.length) === byteLength) {
          return save({ string: entry.string });
        }
      }
      if (indexes.length) return save(null);
    }

    this.log.info(`Querying string at 0x${addr.toString(16)}: psj`);
    // Try direct psj command
    try {
      const out = this.cmdJson(`psj @ 0x${addr.toString(16)}`);
      const section = String(out?.section || "");
      // psj decodes whatever bytes it finds, so an address inside a code
      // section (a function pointer, a branch target) comes back as a
      // garbage "string" of instruction bytes. Never treat code as text.
      if (/__text$|stubs|\.plt\b|\.init\b|\.fini\b/i.test(section)) {
        return save(null);
      }
      // Firmware often embeds literal data in .text. An analyzed instruction
      // or a few printable bytes (including a tagged Thumb address) need
      // separate string evidence before we replace the address with text.
      if (
        /(?:^|\.)text(?:\.|$)/i.test(section) && out?.string &&
        (out.string.length < 4 || this.getFunctionAt(addr)) &&
        !this.stringIndexes(addr).length &&
        !this.flagNameAt(addr)?.startsWith("str.")
      ) return save(null);
      // A relocation describes the bytes at the slot. Printable low
      // bytes of its pointer are not an inline string.
      if (
        (out?.string || /data|const/i.test(section)) &&
        (this.getRelocNameAt(addr) ||
          this.cache.binary.rebaseTargets?.has(addr))
      ) return save(null);
      // IL2CPP metadata slots hold an encoded token until first use; its
      // bytes are not text even when they happen to be printable.
      if (
        /data/i.test(section) &&
        isIl2CppMetadataSlotName(this.getNameAt(addr) ?? undefined)
      ) {
        return save(null);
      }
      if (out && out.string && Radare2Client.looksLikeText(out.string)) {
        return save({ string: out.string, offset: out.offset });
      }
      // psj's type autodetection misreads short strings (< 4 chars) as
      // wide and returns "". pszj reads a plain zero-terminated string;
      // trust it only inside string-bearing sections.
      if (/string|rodata|const|rdata/i.test(section)) {
        const z = this.cmdJson(`pszj @ 0x${addr.toString(16)}`);
        // An empty literal has no printable bytes. Require both readers to
        // agree at the exact address in a dedicated C string section.
        if (
          /(?:^|\.)__cstring$/.test(section) &&
          out.offset === addr && out.type === "ascii" &&
          out.string === "" && out.length === 0 &&
          z?.offset === addr && z.string === "" && z.length === 0
        ) {
          return save({ string: "", offset: addr });
        }
        if (
          z && z.string && z.type === "ascii" &&
          Radare2Client.looksLikeText(z.string)
        ) {
          return save({ string: z.string, offset: z.offset });
        }
      }
    } catch (e) {
      this.log.debug(`psj failed: ${e}`);
    }

    const first = this.stringIndexes(addr)[0];
    return save(
      first === undefined ? null : { string: this.getStrings()[first].string },
    );
  }

  /** Resolve one __DATA.__cfstring record to its backing string. */
  getCFStringAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    const section = this.cfStringSectionAt(addr);
    if (!section) return undefined;

    const cache = this.cache.cfStringCache;
    if (cache.has(addr)) return cache.get(addr);

    const width = this.binaryPointerWidth();
    const recordSize = width * 4;
    if (
      (addr - section.start) % recordSize !== 0 ||
      addr + recordSize > section.end
    ) {
      cache.set(addr, undefined);
      return undefined;
    }

    const values = this.cmdJson(
      `pv${width}j 4 @ 0x${addr.toString(16)}`,
    );
    const words = Array.isArray(values)
      ? values.map((entry: any) => Number(entry?.value))
      : [];
    const flags = words[1];
    const pointer = words[2];
    const length = words[3];
    // Constant NSString records use 0x7c8 for byte strings and 0x7d0 for
    // UTF-16 strings. Reject arbitrary data that merely shares the section.
    if (
      (flags !== 0x7c8 && flags !== 0x7d0) ||
      !Number.isSafeInteger(pointer) || pointer < 0 ||
      !Number.isSafeInteger(length) || length < 0 ||
      (length > 0 && pointer === 0)
    ) {
      cache.set(addr, undefined);
      return undefined;
    }

    const string = this.readCFStringPayload(
      pointer,
      length,
      flags === 0x7d0,
    );
    cache.set(addr, string);
    return string;
  }

  private readCFStringPayload(
    pointer: number,
    length: number,
    wide: boolean,
  ): string | undefined {
    if (length === 0) return "";
    const byteLength = length * (wide ? 2 : 1);
    if (
      !Number.isSafeInteger(byteLength) || byteLength <= 0 ||
      byteLength > 16 * 1024 * 1024 ||
      !Number.isSafeInteger(pointer + byteLength)
    ) {
      return undefined;
    }
    const payload = this.cmdJson(
      `pxj ${byteLength} @ 0x${pointer.toString(16)}`,
    );
    if (!Array.isArray(payload) || payload.length !== byteLength) {
      return undefined;
    }
    const bytes = payload.map(Number);
    if (
      bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
    ) {
      return undefined;
    }

    const chunks: string[] = [];
    const unitsPerChunk = 4096;
    for (let start = 0; start < length; start += unitsPerChunk) {
      const end = Math.min(length, start + unitsPerChunk);
      let chunk = "";
      for (let i = start; i < end; i++) {
        const codeUnit = wide
          ? bytes[i * 2] | (bytes[i * 2 + 1] << 8)
          : bytes[i];
        chunk += String.fromCharCode(codeUnit);
      }
      chunks.push(chunk);
    }
    return chunks.join("");
  }

  private cfStringSectionAt(
    addr: number,
  ): { start: number; end: number } | undefined {
    if (!this.cache.cfStringSections) {
      const sections = this.cmdJson("iSj");
      this.cache.cfStringSections = (Array.isArray(sections) ? sections : [])
        .filter((section: any) =>
          /(?:^|\.)__cfstring$/i.test(String(section?.name || ""))
        )
        .map((section: any) => {
          const start = Number(section.vaddr ?? section.paddr);
          const size = Number(section.vsize ?? section.size);
          return { start, end: start + size };
        })
        .filter((section: any) =>
          Number.isSafeInteger(section.start) &&
          Number.isSafeInteger(section.end) && section.end > section.start
        );
    }
    return this.cache.cfStringSections.find((section) =>
      addr >= section.start && addr < section.end
    );
  }

  private binaryPointerWidth(): number {
    if (!this.cache.binaryPointerWidth) {
      const bits = Number(this.cmdJson("ij")?.bin?.bits) || 64;
      this.cache.binaryPointerWidth = bits <= 32 ? 4 : 8;
    }
    return this.cache.binaryPointerWidth;
  }

  /**
   * Resolve a Mach-O selector reference. A value loaded from __objc_selrefs is
   * a pointer to a C string in __objc_methname, not the string address itself.
   */
  getObjCSelectorAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    const cache = this.cache.objcSelectorCache;
    if (cache.has(addr)) return cache.get(addr);

    const section = this.objCSelectorSectionAt(addr);
    if (!section) {
      cache.set(addr, undefined);
      return undefined;
    }

    let selector: string | undefined;
    if (/objc_methname/i.test(section.name)) {
      selector = this.getStringAt(addr)?.string;
    } else if (/objc_selrefs/i.test(section.name)) {
      const width = this.binaryPointerWidth();
      if ((addr - section.start) % width || addr + width > section.end) return;
      const pointer = this.objCPointerAt(addr);
      if (
        pointer &&
        /objc_methname/i.test(this.objCSelectorSectionAt(pointer)?.name ?? "")
      ) {
        selector = this.getStringAt(pointer)?.string;
      }
    }
    cache.set(addr, selector);
    return selector;
  }

  /** Chained fixups can still occupy the high bits with bin.relocs.apply off. */
  private objCPointerAt(addr: number): number | undefined {
    this.getRelocNameAt(addr);
    const target = this.cache.binary.rebaseTargets?.get(addr);
    if (target !== undefined) return target;
    const values = this.cmdJson(
      `pv${this.binaryPointerWidth()}j 1 @ 0x${addr.toString(16)}`,
    );
    const pointer = Number(Array.isArray(values) ? values[0]?.value : NaN);
    return isAddress(pointer) ? pointer : undefined;
  }

  getObjCMethodEncoding(selector: string): string | null | undefined {
    if (!this.cache.objcMethods) {
      const sections = this.cmdJson("iSj");
      this.cache.objcMethods = objectiveCMethodEncodings(
        Array.isArray(sections) ? sections : [],
        (at, size) => this.readHex(at, size),
        (slot) => {
          this.getRelocNameAt(slot);
          return this.cache.binary.rebaseTargets?.get(slot);
        },
      );
    }
    return this.cache.objcMethods.get(selector);
  }

  getObjCMethodAt(addr: number): ObjectiveCMethod | undefined {
    if (!this.cache.objcOwners) {
      const owners = new Map<number, ObjectiveCMethod | undefined>();
      const classes = this.cmdJson("icj");
      for (const cls of Array.isArray(classes) ? classes : []) {
        if (
          (cls?.lang !== "objc" && cls?.lang !== "swift") ||
          !isAddress(cls.addr) || typeof cls.classname !== "string" ||
          !Array.isArray(cls.methods)
        ) continue;
        for (const method of cls.methods) {
          if (!isAddress(method?.addr) || typeof method.name !== "string") {
            continue;
          }
          const prior = owners.get(method.addr);
          if (!owners.has(method.addr)) {
            owners.set(method.addr, {
              owner: cls.classname,
              classAddress: cls.addr,
              name: method.name,
              lang: cls.lang,
            });
          } else if (
            prior &&
            (prior.owner !== cls.classname || prior.lang !== cls.lang ||
              prior.name !== method.name || prior.classAddress !== cls.addr)
          ) {
            owners.set(method.addr, undefined);
          }
        }
      }
      this.cache.objcOwners = owners;
    }
    return this.cache.objcOwners.get(addr);
  }

  isObjCSuperRef(slot: number, classAddress: number): boolean {
    const section = this.objCSelectorSectionAt(slot);
    if (
      !section?.name.endsWith("__objc_superrefs") || slot % 8 ||
      slot + 8 > section.end || !classAddress
    ) return false;
    const cls = this.objCPointerAt(slot);
    if (!cls || cls % 8) return false;
    // icj can report the metaclass. A class object's first field is its isa.
    const data = this.objCSelectorSectionAt(cls);
    return !!data?.name.endsWith("__objc_data") && cls + 8 <= data.end &&
      (cls === classAddress || this.objCPointerAt(cls) === classAddress);
  }

  private objCSelectorSectionAt(
    addr: number,
  ): { name: string; start: number; end: number } | undefined {
    if (!this.cache.objcSelectorSections) {
      const sections = this.cmdJson("iSj");
      this.cache.objcSelectorSections =
        (Array.isArray(sections) ? sections : [])
          .filter((section: any) =>
            /objc_(?:selrefs|methname|superrefs|data)$/i.test(
              String(section?.name || ""),
            )
          )
          .map((section: any) => {
            const start = Number(section.vaddr ?? section.paddr);
            const size = Number(section.vsize ?? section.size);
            return {
              name: String(section.name),
              start,
              end: start + size,
            };
          })
          .filter((section: any) =>
            Number.isSafeInteger(section.start) &&
            Number.isSafeInteger(section.end) && section.end > section.start
          );
    }
    return this.cache.objcSelectorSections.find((section) =>
      addr >= section.start && addr < section.end
    );
  }

  /**
   * Raw memory decoded by psj — unmapped 0xff filler, instruction bytes,
   * pointer tables — is only a string when it reads like one: printable,
   * with at most a small share of non-ASCII (UTF-8) characters.
   */
  static looksLikeText(s: string): boolean {
    if (s.length === 0) return false;
    let nonAscii = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return false;
      if (c === 0x7f) return false;
      if (c > 0x7e) nonAscii++;
    }
    return nonAscii * 5 <= s.length;
  }

  /** Only proven T-marked forwarders can borrow a relocation's callee name. */
  resolveStubTarget(addr: number): string | undefined {
    return this.getFunctionSummary(addr)?.forwardTarget?.name;
  }

  /**
   * Demangle a C++ symbol to its `Class::method` form without the parameter
   * list, e.g. `_ZN7Counter3setEi` -> `Counter::set`. Returns undefined when
   * the name is not a mangled C++ symbol. Cached.
   */
  private demangleName(name: string): string | undefined {
    if (!name.startsWith("_Z")) return undefined;
    const cache = this.cache.demangleCache;
    if (cache.has(name)) return cache.get(name) || undefined;
    let out: string | null = null;
    try {
      const raw = String(this.query(`iD cxx ${name}`) ?? "").trim();
      if (raw && raw !== name && !raw.includes("Usage")) {
        out = parseCPlusPlusSignature(raw)?.qualifiedName ?? raw;
      }
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
    cache.set(name, out);
    return out || undefined;
  }

  /**
   * The relocation symbol name at an exact address, spelled as r2's reloc flag
   * (`reloc.__stack_chk_guard`). `fdj`/`fd` answer with the covering
   * `segment.__DATA_CONST` flag for a GOT slot, hiding the reloc that actually
   * names it; the reloc table (`irj`) carries the real name. Cached per file.
   */
  getRelocNameAt(addr: number): string | undefined {
    if (!isAddress(addr)) return undefined;
    let cache = this.cache.binary.relocNames;
    if (!cache) {
      cache = new Map<number, string>();
      const raw = this.cmdJson(`irj`);
      const relocs = Array.isArray(raw) ? raw : [];
      for (const reloc of relocs) {
        const vaddr = reloc?.vaddr;
        const name = reloc?.name;
        if (!isAddress(vaddr)) continue;
        if (typeof name === "string" && name.length > 0) {
          if (!cache.has(vaddr)) cache.set(vaddr, `reloc.${name}`);
        } else if (
          reloc?.type === "SET_64" && reloc.ntype === 0 &&
          isAddress(reloc.addend) && !reloc.is_ifunc
        ) {
          (this.cache.binary.rebaseTargets ??= new Map()).set(
            vaddr,
            reloc.addend,
          );
        }
      }
      this.cache.binary.relocNames = cache;
    }
    return cache.get(addr);
  }

  getNameAt(addr: number): string | null {
    const name = this.flagNameAt(addr);
    if (!isAddress(addr)) return name;
    // r2's Swift flag names can be mis-demangled or truncated (a type
    // demangling cache reads as `closure.thunk`); the mangled symbol at the
    // address carries the entity, so name it from the demangler instead.
    const swift = swiftNameFromMangled(this.getMangledName(addr));
    if (!swift) return name;
    return name?.startsWith("sym.imp.") ? `sym.imp.${swift}` : `sym.${swift}`;
  }

  private flagNameAt(addr: number): string | null {
    if (!isAddress(addr) || addr > 0xFFFFFFFFFFFF) return null;
    const cache = this.cache.nameCache;
    if (cache.has(addr)) return cache.get(addr)!;
    let name: string | null = null;
    try {
      const flag = this.getFlagAt(addr);
      if (flag && (flag.addr === undefined || flag.addr === addr)) {
        name = objcSelectorFlag(flag) ?? flag.name;
      }
    } catch (e) {
      this.log.debug(`fdj failed: ${e}`);
    }
    if (!name || /^(?:section|segment|global)\./.test(name)) {
      try {
        name = this.getSymbolNameAt(addr) ?? name;
      } catch (e) {
        this.log.debug(`isj failed: ${e}`);
      }
    }
    cache.set(addr, name);
    return name;
  }

  private getSymbolNameAt(addr: number): string | undefined {
    const cache = this.cache.binary;
    if (cache.symbolNames === undefined) {
      // Unsized symbols can only name their exact entry. Avoid demangling
      // the full table when the raw names prove there is at most one.
      const names = this.rawSymbolNamesAt(addr);
      if (names?.length === 0) return;
      if (names?.length === 1) {
        const only = this.firstSymbolAt(addr);
        if (only) return only.flagname || only.name;
      }
      const rows = this.symbolTable();
      cache.symbolNames = rows && this.indexSymbolNames(rows);
    }
    if (cache.symbolNames) return cache.symbolNames.get(addr);
    // Adapters without a symbol table may still answer address queries.
    const rows = symbolRows(this.cmdJson(`isj @ 0x${addr.toString(16)}`));
    const name = rows && this.indexSymbolNames(rows, addr).get(addr);
    if (name) return name;
    const symbol = this.firstSymbolAt(addr);
    return symbol?.flagname || symbol?.name;
  }

  private indexSymbolNames(
    rows: AddressedSymbol[],
    exact?: number,
  ): Map<number, string> {
    const names = new Map<number, string>();
    for (const row of rows) {
      const addr = row.vaddr;
      if (!row.name || exact !== undefined && addr !== exact) continue;
      const known = names.get(addr);
      if (known?.startsWith("sym.imp.")) continue;
      const name = row.flagname || row.name;
      if (!known || name.startsWith("sym.")) {
        names.set(addr, name);
      }
    }
    return names;
  }

  getGlobalAt(addr: number): GlobalVariableInfo | undefined {
    if (!isAddress(addr)) return;
    if (!this.cache.globals) {
      const globals = new Map<number, GlobalVariableInfo>();
      this.cache.globals = globals;
      let rows: unknown;
      try {
        rows = this.cmdJson("avgj");
      } catch (e) {
        this.log.debug(`avgj unavailable: ${e}`);
      }
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (
            !row || !isReadRange(row.addr, row.size) ||
            typeof row.name !== "string" || !row.name.trim() ||
            typeof row.type !== "string" || !row.type.trim()
          ) continue;
          const { addr, name, size, type } = row;
          globals.set(addr, { addr, name, size, type });
        }
      }
    }
    return this.cache.globals.get(addr);
  }

  getTypeLinks(): ReadonlyMap<number, string> {
    if (this.cache.typeLinks) return this.cache.typeLinks;
    const types = new Map<number, string>();
    this.cache.typeLinks = types;
    try {
      const links = this.cmdJson("tlj")?.types;
      for (const link of Array.isArray(links) ? links : []) {
        if (!link || typeof link !== "object") continue;
        for (const [key, type] of Object.entries(link)) {
          if (
            /^0x[0-9a-f]+$/i.test(key) && isAddress(Number(key)) &&
            typeof type === "string"
          ) {
            types.set(Number(key), type);
          }
        }
      }
    } catch (e) {
      this.log.debug(`tlj unavailable: ${e}`);
    }
    return types;
  }

  frameSizeAt(addr: number) {
    return this.functionInfoAt(addr).find((f) => f.addr === addr)?.stackframe;
  }

  hasCallingConvention(name: string): boolean {
    return /^[\w.-]+$/.test(name) &&
      this.query("afcl").split(/\s+/).includes(name);
  }

  functionReferences(addr: number) {
    const rows = this.cmdJson(`axffj @ 0x${addr.toString(16)}`);
    return Array.isArray(rows)
      ? rows.filter((r) => isAddress(r?.at) && isAddress(r.ref)) as {
        at: number;
        ref: number;
        type: string;
      }[]
      : [];
  }

  /** Anonymous objects must lie entirely in non-executable writable storage. */
  writableObjectName(addr: number, size: number): string | undefined {
    if (!isReadRange(addr, size)) return;
    const writable = (perm: string) =>
      typeof perm === "string" && perm.includes("w") && !perm.includes("x");
    const sections = this.cmdJson("iSj");
    if (Array.isArray(sections) && sections.length) {
      if (
        !sections.some((s) =>
          writable(s?.perm) && isReadRange(s.vaddr, s.vsize ?? s.size) &&
          addr >= s.vaddr && addr - s.vaddr <= (s.vsize ?? s.size) - size
        )
      ) return;
    } else {
      const maps = this.cmdJson("omj");
      if (
        !Array.isArray(maps) ||
        !maps.some((m) =>
          writable(m?.perm) && isAddress(m.from) && isAddress(m.to) &&
          addr >= m.from && addr + size - 1 <= m.to
        )
      ) return;
    }
    const symbol = this.symbolAt(addr);
    if (symbol?.vaddr !== undefined) {
      return symbol.vaddr === addr && symbol.size === size
        ? symbol.name
        : undefined;
    }
    return "global_" + addr.toString(16);
  }

  getGlobalContaining(addr: number): GlobalVariableInfo | undefined {
    if (!isAddress(addr)) return;
    const exact = this.getGlobalAt(addr);
    if (exact) return exact;
    if (!this.cache.globalRanges) {
      const ranges = new Map(this.cache.globals);
      for (const [base, type] of this.getTypeLinks()) {
        if (ranges.has(base)) continue;
        const size = (this.parseCType(type)?.size ?? 0) / 8;
        if (isReadRange(base, size)) {
          ranges.set(base, { addr: base, type, size, name: "" });
        }
      }
      this.cache.globalRanges = [...ranges.values()].sort((a, b) =>
        a.addr - b.addr
      );
    }
    const ranges = this.cache.globalRanges;
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (ranges[mid].addr <= addr) lo = mid + 1;
      else hi = mid;
    }
    const object = ranges[lo - 1];
    if (!object || addr - object.addr >= object.size) return;
    if (!object.name) {
      // A type link has storage but no name. Only an exact flag or loader
      // symbol can supply it. Preserve the generated name for section gaps.
      const name = this.flagNameAt(object.addr)?.replace(/^(?:obj|sym)\./, "");
      object.name = name && /^[A-Za-z_]\w*$/.test(name)
        ? name
        : "global_" + object.addr.toString(16);
    }
    return object;
  }

  getFlagAt(addr: number): FlagInfo | null {
    if (!isAddress(addr)) return null;
    const cache = this.cache.flagCache;
    if (!cache.has(addr)) {
      let flag = selectFlag(this.cmdJson(`fdj @ 0x${addr.toString(16)}`), addr);
      // fdj omits the size. A covering ELF object's extent lets memory
      // rendering retain its byte displacement without naming unrelated data.
      if (
        typeof flag?.addr === "number" && flag.addr < addr &&
        typeof flag.size !== "number"
      ) {
        const symbol = this.symbolAt(addr);
        if (
          symbol && symbol.vaddr === flag.addr && symbol.size !== undefined &&
          symbol.size > addr - flag.addr
        ) flag = { ...flag, size: symbol.size };
        else {
          const size = this.regionSize(flag.name, flag.addr);
          if (size !== undefined) flag = { ...flag, size };
        }
      }
      cache.set(addr, flag);
    }
    return cache.get(addr)!;
  }

  /** Extent of the region a loader flag names. The nearest flag below an
   * unmapped constant is usually the last segment, which does not cover it. */
  private regionSize(flag: string, start: number): number | undefined {
    const region = flag.match(/^(section|segment)\.(.+)$/);
    if (!region) return;
    const rows = this.cmdJson(region[1] === "segment" ? "iSSj" : "iSj");
    const row = (Array.isArray(rows) ? rows : []).find((r) =>
      r?.vaddr === start && r.name === region[2]
    );
    const size = row?.vsize ?? row?.size;
    return isAddress(size) ? size : undefined;
  }

  /** Fetch comments (`CCj` JSON). */
  getComments(): { addr: number; comment: string }[] {
    if (this.cache.comments) return this.cache.comments;
    this.log.info("Fetching comments: CCj");
    const comments = commentRows(this.cmdJson("CCj"));
    this.cache.comments = comments;
    return comments;
  }

  /**
   * Comments inside the function at `addr` (`CCfj`): a large binary can
   * carry hundreds of thousands of comments, too many to list per function.
   */
  getFunctionCommentMap(addr: number): ReadonlyMap<number, string> {
    if (this.cache.commentsByAddress) return this.cache.commentsByAddress;
    // CCfj picks the first function containing addr: list them all when
    // none or several functions do
    const rows = this.functionInfoAt(addr);
    if (rows.length !== 1 || rows[0]?.addr !== addr) {
      return this.getCommentMap();
    }
    const cache = this.cache.functionComments;
    let map = cache.get(addr);
    if (!map) {
      const rows = commentRows(this.cmdJson(`CCfj @ 0x${addr.toString(16)}`));
      map = new Map(rows.map(({ addr, comment }) => [addr, comment]));
      cache.set(addr, map);
    }
    return map;
  }

  /** The comment at `addr` (`CC.`), without listing every comment. */
  getCommentAt(addr: number): string | undefined {
    if (this.cache.commentsByAddress) {
      return this.cache.commentsByAddress.get(addr);
    }
    if (!isAddress(addr)) return undefined;
    const cache = this.cache.commentAt;
    if (!cache.has(addr)) {
      // CC. prints the comment and a newline, or nothing
      const out = this.query(`CC. @ 0x${addr.toString(16)}`);
      cache.set(addr, out ? out.replace(/\n$/, "") : undefined);
    }
    return cache.get(addr);
  }

  getCommentMap(): ReadonlyMap<number, string> {
    return this.cache.commentsByAddress ??= new Map(
      this.getComments().map(({ addr, comment }) => [addr, comment]),
    );
  }

  /** Fetch function type metadata via 'tfj' (JSON). */
  getFunctionTypesJson(): unknown {
    if (this.cache.functionTypes) return this.cache.functionTypes;
    this.log.info("Fetching function types: tfj");
    const out: unknown = this.cmdJson("tfj");
    const rows = out && typeof out === "object" && "types" in out
      ? out.types
      : out;
    const types = new Map<string, AnalyzedSignature>();
    if (rows && typeof rows === "object") {
      for (const row of Object.values(rows)) {
        if (isSignature(row) && row.name) types.set(row.name, row);
      }
    }
    this.cache.functionTypes = rows;
    this.cache.functionTypeMap = types;
    this.cache.staleFunctionTypes.clear();
    return rows;
  }

  /** Fetch C declarations for function types via 'tfc'. */
  getFunctionTypesC(): string {
    return this.cachedDeclaration("tfc", "function types");
  }

  /** Resolve an exact typedef without interpolating its name into a command. */
  getTypeAlias(name: string): string | undefined {
    if (!/^[A-Za-z_]\w*$/.test(name)) return undefined;
    if (!this.cache.typeAliases) {
      this.cache.typeAliases = typeAliasesFromStore(this.typeStore());
    }
    return this.cache.typeAliases.get(name);
  }

  private typeStore(): string {
    return this.cache.typeStore ??= this.context.pipe.analysis?.typeRows() ??
      this.query("k anal/types/*");
  }

  /** Resolve r2's existing DWARF address link without guessing its sanitized key. */
  private addressLinkedFunctionType(
    addr: number,
  ): AnalyzedSignature | null | undefined {
    if (!Number.isSafeInteger(addr) || addr < 0) return undefined;
    this.cache.functionTypeLinks ??= functionTypeLinksFromStore(
      this.typeStore(),
    );
    const key = this.cache.functionTypeLinks.get(addr);
    return key ? this.exactFunctionType(key) : undefined;
  }

  private linkedSourcePrototype(
    addr: number,
  ): NativeSourcePrototype | undefined {
    const linked: unknown = this.addressLinkedFunctionType(addr);
    if (
      !linked || typeof linked !== "object" ||
      !("name" in linked) || typeof linked.name !== "string" ||
      !("ret" in linked) || typeof linked.ret !== "string" ||
      !("args" in linked) || !Array.isArray(linked.args) ||
      !linked.args.every((arg) =>
        typeof arg?.name === "string" && typeof arg?.type === "string"
      )
    ) return;
    return { name: linked.name, ret: linked.ret, args: linked.args };
  }

  /** Keep source types separate from the machine prototype for split Rust values. */
  getRustSource(addr: number): {
    signature?: NativeSourcePrototype;
    attributes?: AnalyzedFunctionInfo["rust"];
  } | undefined {
    if (this.getBinLang() !== "rust") return undefined;
    const attributes = this.functionInfoAt(addr).find((row) =>
      row.addr === addr
    )?.rust;
    const signature = attributes?.nocall
      ? undefined
      : this.linkedSourcePrototype(addr);
    return { signature, attributes };
  }

  /** Rust's qualified symbol and DWARF's C-safe type key are different names. */
  private rustFunctionType(name: string): NativeSourcePrototype | undefined {
    if (
      this.getBinLang() !== "rust" ||
      !/^(?:(?:sym|dbg)\.)?[A-Za-z_][A-Za-z0-9_:]*$/.test(name)
    ) return undefined;
    const addr = this.resolveAddress(name);
    if (addr === null || addr <= 0) return undefined;
    const source = this.getRustSource(addr)?.signature;
    if (!source) return undefined;
    const bits = Number(this.cmdJson("ij")?.bin?.bits);
    if (bits !== 32 && bits !== 64) return undefined;
    const ret = rustScalarType(source.ret, bits);
    if (!ret || ret.size > bits) return;
    const args = [];
    for (const arg of source.args) {
      const type = rustScalarType(arg.type, bits);
      if (!type || !type.size || type.size > bits) return;
      args.push({ ...arg, type: type.name });
    }
    return { name: rustSymbolName(name), ret: ret.name, args };
  }

  /** Lookup a function type by name (using loaded tfj). */
  getFunctionType(name: string | number): AnalyzedSignature | null | undefined {
    if (typeof name === "string") {
      const go = this.cache.goFunctions?.size
        ? goRuntimePrototype(name)
        : undefined;
      if (go) return { name, ...go };
      if (this.cache.goFunctions?.size) {
        const fact = [...this.cache.goFunctions.values()].find((f) =>
          f.name === name
        );
        if (fact) {
          const sig = this.getCallableSignature(name, fact.addr);
          if (sig) return { ...sig, ret: sig.return };
        }
      }
      const rust = this.rustFunctionType(name);
      if (rust) return rust;
      const java = parseJavaMethodDescriptor(name);
      if (java) {
        // Call flavour (static versus receiver-based) lives on the invoke
        // instruction, not in a JVM method descriptor. Keep argument typing
        // with InstructionMapper, which has that instruction context.
        return { name, ret: java.returnType, args: [] };
      }
      const csharp = parseCSharpMethodSignature(name);
      if (csharp) {
        return {
          name: csharp.raw,
          ret: csharp.isConstructor ? csharp.owner : csharp.returnType,
          args: csharp.parameters.map((parameter, index) => ({
            name: parameter.name || `arg${index}`,
            type: parameter.type,
          })),
        };
      }
    }
    if (typeof name === "number") {
      const linked = this.addressLinkedFunctionType(name);
      if (linked) return linked;
      // try to resolve name from address
      const nm = this.getNameAt?.(name);
      return nm ? this.resolveFunctionType(nm) : null;
    }
    return this.resolveFunctionType(name);
  }

  /** tfj prototype when present, else the afcfj calling-convention view. */
  private resolveFunctionType(
    name: string,
  ): AnalyzedSignature | null | undefined {
    const fromTypes = this.lookupFunctionTypeByName(name);
    if (fromTypes) return fromTypes;
    const callable = this.getCallableSignature(name);
    if (!callable) return null;
    // Normalize afcfj's shape ({return, args:[{name:"...",type:""}]}) to the
    // tfj shape consumers expect ({ret, args with type "..." for varargs}).
    const args = Array.isArray(callable.args)
      ? callable.args.map((a) =>
        a && a.name === "..." ? { ...a, type: "..." } : a
      )
      : [];
    return {
      name: callable.name,
      ret: callable.return,
      args,
      reflowInferredSignature: callable.reflowExactSignature !== true,
    };
  }

  /** Exact-name prototype lookup after normalizing symbol prefixes. */
  private lookupFunctionTypeByName(
    name: string,
  ): AnalyzedSignature | null | undefined {
    const exact = this.exactFunctionType(name);
    if (exact) return exact;
    const stripped = name.replace(/^sym\.imp\./, "").replace(/^sym\./, "");
    if (stripped !== name) {
      const prototype = this.exactFunctionType(stripped);
      if (prototype) return prototype;
    }
    const unprefixed = stripped.replace(/^_+/, "");
    return unprefixed === stripped
      ? null
      : this.exactFunctionType(unprefixed) ?? null;
  }

  private exactFunctionType(
    name: string,
  ): AnalyzedSignature | null | undefined {
    const native = this.context.pipe.analysis;
    if (native && !this.cache.functionTypeMap) {
      const types = this.cache.namedFunctionTypes;
      if (types.has(name)) return types.get(name);
      const prototype: unknown = native.functionType(name);
      if (
        prototype === null || isSignature(prototype) && prototype.name === name
      ) {
        types.set(name, prototype);
        return prototype;
      }
    }
    if (
      !this.cache.functionTypeMap || this.cache.staleFunctionTypes.has(name)
    ) {
      this.getFunctionTypesJson();
    }
    return this.cache.functionTypeMap?.get(name);
  }

  /** Fetch struct metadata via 'tsj' (JSON). */
  getStructsJson(): readonly unknown[] {
    return this.structMetadata().rows;
  }

  private structMetadata() {
    if (this.cache.structs) return this.cache.structs;
    this.log.info("Fetching structs: tsj");
    const out: unknown = this.cmdJson("tsj");
    const listed: readonly unknown[] = Array.isArray(out) ? out : [];
    const layouts = structLayoutsFrom(listed);
    let rows = listed;
    try {
      const missing = addStoredStructs(
        this.typeStore(),
        layouts,
        this.getBaseTypeSizes(),
      );
      if (missing.length) rows = [...listed, ...missing];
    } catch (e) {
      this.log.debug("type store fallback failed: " + e);
    }
    try {
      for (const [name, fields] of structLayoutsFrom(this.cmdJson("tuj"))) {
        if (
          layouts.has(name) || !fields.length ||
          fields.some((f) => f.offset !== 0 || !f.size)
        ) continue;
        layouts.set(name, fields.map((f) => ({ ...f, union: true })));
      }
    } catch (e) {
      this.log.debug(`tuj unavailable: ${e}`);
    }
    return this.cache.structs = { rows, layouts };
  }

  /** Fetch struct declarations as C via 'tsc'. */
  getStructsC(): string {
    return this.cachedDeclaration("tsc", "structs");
  }

  /** Fetch enum metadata via 'tej' (JSON). */
  getEnumsJson(): any {
    if (this.cache.enums) return this.cache.enums;
    this.log.info("Fetching enums: tej");
    const out = this.context.pipe.analysis?.enums() ?? this.cmdJson("tej");
    this.cache.enums = out;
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
      this.cache.enumReverse = rev;
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
    return out;
  }

  /** Fetch enum declarations as C via 'tec'. */
  getEnumsC(): string {
    return this.cachedDeclaration("tec", "enums");
  }

  private cachedDeclaration(command: string, subject: string): string {
    const cached = this.cache.cDeclarations.get(command);
    if (cached) return cached;
    this.log.info(`Fetching ${subject} as C: ${command}`);
    try {
      const result = this.query(command);
      this.cache.cDeclarations.set(command, result);
      return result;
    } catch (e) {
      this.log.debug(`${command} failed: ${e}`);
      return "";
    }
  }

  /** Lookup enum member name for a numeric value if available. */
  getEnumNameForValue(value: number | bigint): string | undefined {
    this.getEnumsJson();
    const v = Number(value);
    return this.cache.enumReverse.get(v) || undefined;
  }

  /** Execute a radare2 command, returning raw string output. */
  private query(cmd: string): string {
    return this.context.pipe.cmd(cmd);
  }

  /** Raw host commands may mutate metadata; invalidate even when a command fails. */
  cmd(command: string): string {
    try {
      return this.context.pipe.cmd(command);
    } finally {
      this.invalidateMetadata();
    }
  }

  /** Execute a radare2 JSON command and parse the result. */
  private cmdJson(cmd: string): any {
    const cache = BINARY_METADATA_JSON.has(cmd)
      ? this.cache.binary.json
      : this.cache.json;
    const memoize = METADATA_JSON.has(cmd);
    if (memoize && cache.has(cmd)) return cache.get(cmd);
    const out = this.query(cmd);
    if (!out || !out.trim()) {
      // Empty output means the command had no answer (e.g. afcfj on an
      // indirect-call register target), not malformed JSON.
      if (memoize) cache.set(cmd, null);
      return null;
    }
    try {
      const parsed = JSON.parse(out);
      if (memoize) cache.set(cmd, parsed);
      return parsed;
    } catch (e) {
      this.log.error(`Failed to parse JSON from '${cmd}': ${e}`);
      return null;
    }
  }

  private canReadDartMetadata(): boolean {
    const binary = this.cache.binary;
    if (binary.dartMetadataAvailable === undefined) {
      binary.dartMetadataAvailable = false;
      try {
        const plugins = this.cmdJson("Lcj");
        if (
          Array.isArray(plugins) &&
          plugins.some((plugin) => plugin?.name === "r2flutter")
        ) {
          // The header probe supports stripped snapshots and reports a miss
          // in JSON. The function dump prints a diagnostic on stderr.
          const header = this.cmdJson("r2flutter -q -j -H");
          binary.dartWordBytes = header?.cws;
          binary.dartVersion = header?.dart_version;
          binary.dartMetadataAvailable = [header?.vm_data, header?.iso_data]
            .some((addr) => isAddress(addr) && addr > 0);
        }
      } catch (error) {
        this.log.debug(`Dart snapshot probe failed: ${error}`);
      }
    }
    return binary.dartMetadataAvailable;
  }

  /**
   * Resolve an absolute ObjectPool slot address: r2flutter -AA seeds
   * anal.gp with the pool base, so `[PP + off]` reaches the AST as `[addr]`.
   */
  resolveDartPoolAddress(addr: number): DartPoolRef | undefined {
    if (this.cache.dartPoolBase === undefined) {
      const gp = Number(this.query("e anal.gp").trim());
      this.cache.dartPoolBase = Number.isSafeInteger(gp) && gp > 0 ? gp : 0;
    }
    const base = this.cache.dartPoolBase;
    if (!base || addr < base || addr - base >= 0x1000000) return undefined;
    return this.resolveDartPoolRef(addr - base);
  }

  /** Resolve a Dart AOT ObjectPool slot at `[PP + offset]` via r2flutter. */
  resolveDartPoolRef(offset: number): DartPoolRef | undefined {
    if (!isAddress(offset) || !this.canReadDartMetadata()) return undefined;
    if (this.cache.dartPoolCache.has(offset)) {
      return this.cache.dartPoolCache.get(offset) ?? undefined;
    }
    let result: DartPoolRef | null = null;
    try {
      const j = this.cmdJson(`r2flutter -jO pp+${offset}`);
      const slot = j?.pp_slot;
      if (
        slot?.resolved_kind && slot.resolved !== false &&
        (slot.pp_offset === undefined || slot.pp_offset === offset) &&
        (!/^(?:one_byte_|two_byte_)?string$/.test(slot.resolved_kind) ||
          typeof slot.resolved_name === "string")
      ) {
        result = {
          kind: String(slot.resolved_kind),
          name: typeof slot.resolved_name === "string"
            ? slot.resolved_name
            : "",
          cid: typeof slot.resolved_cid === "number"
            ? slot.resolved_cid
            : undefined,
        };
      }
    } catch {
      result = null;
    }
    this.cache.dartPoolCache.set(offset, result);
    return result ?? undefined;
  }

  // Recent snapshots can retain names without signatures. Stubs also
  // have no signature. Never select one of several conflicting entries.
  getDartFunction(addr: number) {
    if (!this.canReadDartMetadata()) return;
    if (!this.cache.dartFunctions) {
      const index = this.cache.dartFunctions = new Map<
        number,
        { name?: string; signature?: string } | null
      >();
      const rows = this.cmdJson("r2flutter -q -j -f");
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const address = row?.addr ?? row?.offset;
          const name = typeof row?.name === "string" ? row.name : undefined;
          const signature = typeof row?.signature === "string"
            ? row.signature
            : undefined;
          if (!isAddress(address) || (!name && !signature)) continue;
          const previous = index.get(address);
          if (previous === undefined) index.set(address, { name, signature });
          else if (
            previous?.name !== name || previous?.signature !== signature
          ) index.set(address, null);
        }
      }
    }
    const fact = this.cache.dartFunctions.get(addr);
    if (!fact) return;
    if (
      fact.name?.includes(".get:") && fact.signature &&
      !fact.signature.endsWith("()")
    ) {
      // The function dump can take a name and a receiver from different
      // aliases of a shared entry. Do not mix them into one declaration.
      const method = this.getDartMethod(addr);
      if (
        !method ||
        fact.name !==
          "method." + (method.owner + "." + method.name).replace(/@/g, "_") ||
        !fact.signature.endsWith("(" + method.owner + ")")
      ) return;
    }
    return fact;
  }

  /** Index only on demand. AOT can share one getter across unrelated classes. */
  getDartMethod(addr: number): DartMethod | undefined {
    if (!this.canReadDartMetadata()) return;
    const cache = this.cache.binary;
    if (!cache.dartMethods) {
      const index = cache.dartMethods = new Map<number, DartMethod | null>();
      const classes = this.cmdJson("r2flutter -q -j -c");
      const bytes = cache.dartWordBytes;
      if (Array.isArray(classes)) {
        for (const cls of classes) {
          if (!Array.isArray(cls?.methods)) continue;
          const fields = new Map<number, DartField>();
          const size = cls.layout?.instance_size;
          if (
            (bytes === 4 || bytes === 8) && Number.isSafeInteger(size) &&
            Array.isArray(cls.fields)
          ) {
            const seen = new Set<number>();
            for (const f of cls.fields) {
              if (!f || f.flags?.static === true) continue;
              const { offset, name } = f;
              if (seen.has(offset)) fields.delete(offset);
              else if (
                typeof name === "string" && f.flags?.static === false &&
                !f.flags.late && Number.isSafeInteger(offset) &&
                offset >= bytes && offset % bytes === 0 &&
                offset + bytes <= size
              ) {
                fields.set(offset, { name, offset, bytes });
              }
              seen.add(offset);
            }
          }
          for (const m of cls.methods) {
            const entry = m?.entry;
            if (!isAddress(entry) || !entry) continue;
            if (
              index.has(entry) || typeof m.owner !== "string" ||
              m.owner !== cls.name || typeof m.name !== "string" ||
              typeof m.kind !== "string"
            ) {
              index.set(entry, null);
              continue;
            }
            const method: DartMethod = {
              library: cls.library?.name,
              name: m.name,
              owner: m.owner,
              kind: m.kind,
            };
            index.set(entry, method);
            if (
              fields.size && m.kind === "ImplicitGetter" &&
              m.name.startsWith("get:")
            ) {
              const matches = cls.fields.filter((f: { name?: string }) =>
                f?.name === m.name.slice(4)
              );
              if (matches?.length === 1) {
                method.field = fields.get(matches[0].offset);
              }
            }
            // Dart 3.4 Function::StaticBit follows kind, recognizer and async bits.
            if (
              fields.size && m.kind === "RegularFunction" &&
              /^3\.4\./.test(cache.dartVersion ?? "") &&
              Number.isSafeInteger(m.kind_tag) &&
              !(m.kind_tag & 0x10000)
            ) method.instanceFields = fields;
          }
        }
      }
    }
    return cache.dartMethods.get(addr) ?? undefined;
  }

  getDartFunctionSignature(addr: number): string | undefined {
    return this.getDartFunction(addr)?.signature;
  }

  /** Return current seek/offset as number (or null on failure). */
  getCurrentOffset(): number | null {
    return this.resolveAddress("$$");
  }

  /**
   * Evaluate an r2 numeric expression (address, flag or symbol name such
   * as `main`) to a number, or null when it cannot be resolved.
   */
  resolveAddress(expr: string): number | null {
    try {
      const n = Number(this.query(`?v ${expr}`).trim());
      return isAddress(n) ? n : null;
    } catch (e) {
      this.log.debug(`resolveAddress(${expr}) failed: ` + e);
      return null;
    }
  }
}

function sameMethod(
  a: CPlusPlusFunctionFact,
  b: CPlusPlusFunctionFact,
): boolean {
  return a.owner === b.owner && a.signature === b.signature &&
    a.isStatic === b.isStatic && a.isConst === b.isConst;
}
