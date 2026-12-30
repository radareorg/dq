import type { R2Pipe } from "../r2pipe.ts";
import type { ConventionDatabase } from "./ConventionDatabase.ts";
import type { NativeAnalysis } from "./NativeAnalysis.ts";
import type {
  AddressedSymbol,
  DartPoolRef,
  LoaderSymbol,
} from "./Radare2Client.ts";
import type {
  CPlusPlusClassFact,
  CPlusPlusFunctionFact,
} from "../semantics/CPlusPlusTypes.ts";
import type {
  AnalysisHint,
  AnalyzedFunctionInfo,
  AnalyzedSignature,
  EsilFunctionAccess,
  ExceptionHandlerInfo,
  ExportedFunctionSignature,
  FlagInfo,
  FunctionVariableInfo,
  GlobalVariableInfo,
  JNINativeMethodFact,
  LoaderString,
  SyscallConvention,
  SyscallInfo,
  VariableAccess,
} from "./RadareInterface.ts";
import type { StructLayouts } from "../types/StructLayout.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type { ThunkTarget } from "../analysis/Thunk.ts";
import type { RegisterRows } from "../arch/RegisterProfile.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** Loader/profile tables unaffected by typed name, prototype, variable or comment edits. */
class BinaryMetadataCache {
  // Compare against a fresh host read before using these write receipts.
  exported = new Map<
    number,
    {
      name?: string;
      signature?: ExportedFunctionSignature;
      locals?: Map<string, string>;
    }
  >();
  json = new Map<string, any>();
  dartMetadataAvailable?: boolean;
  dartWordBytes?: number;
  dartVersion?: string;
  dartMethods?: Map<number, import("./RadareInterface.ts").DartMethod | null>;
  registerRows?: RegisterRows | null;
  dartRegisterProfile?: RegisterRows;
  registerModel?: { profile: unknown; model: ArchModel };
  mangledMap?: Map<number, string | string[]>;
  symbolNames?: Map<number, string> | null;
  symbols?: AddressedSymbol[] | null;
  cPlusPlusSymbols?: Map<number, LoaderSymbol>;
  classFacts?: Map<string, CPlusPlusClassFact>;
  goBinary?: boolean;
  relocNames?: Map<number, string>;
  rebaseTargets?: Map<number, number>;
  swiftWitnessSnapshot?: {
    ranges: Map<number, string>;
    entries: import("./SwiftWitnesses.ts").SwiftWitnessIndex;
  };
  classMethodAddrs?: Set<number>;
  rawSymbols?: { vaddr: number; size: number; name: string }[] | null;
  rawSymbolIndex?: { first: Map<number, number>; next: Int32Array };
  rawSymbolsSized?: boolean;
  symbolAt?: Map<number, LoaderSymbol | undefined>;
  cPlusPlusFunctionAt?: Map<number, CPlusPlusFunctionFact | undefined>;
  cPlusPlusSymbolFunctions?: Map<number, CPlusPlusFunctionFact>;
  cPlusPlusSymbolFunctionsByName?: Map<string, CPlusPlusFunctionFact[]>;
  strings?: LoaderString[];
  stringIndexAt?: Map<number, number[]>;
  stringSymbols?: Map<string, number>;
}

/** Loader output: fixed while the same bin objects stay loaded at the same addresses. */
const LOADER_JSON = ["ij", "iSj", "irj", "iwj", "icj"];

/** The tables of `from` that come from the loader alone, never register profiles or plugins. */
function loaderTables(from: BinaryMetadataCache): BinaryMetadataCache {
  const kept = new BinaryMetadataCache();
  for (const cmd of LOADER_JSON) {
    if (from.json.has(cmd)) kept.json.set(cmd, from.json.get(cmd));
  }
  kept.exported = from.exported;
  kept.mangledMap = from.mangledMap;
  kept.symbolNames = from.symbolNames;
  kept.symbols = from.symbols;
  kept.cPlusPlusSymbols = from.cPlusPlusSymbols;
  kept.classFacts = from.classFacts;
  kept.goBinary = from.goBinary;
  kept.relocNames = from.relocNames;
  kept.rebaseTargets = from.rebaseTargets;
  kept.swiftWitnessSnapshot = from.swiftWitnessSnapshot;
  kept.classMethodAddrs = from.classMethodAddrs;
  kept.rawSymbols = from.rawSymbols;
  kept.rawSymbolIndex = from.rawSymbolIndex;
  kept.rawSymbolsSized = from.rawSymbolsSized;
  kept.symbolAt = from.symbolAt;
  kept.cPlusPlusFunctionAt = from.cPlusPlusFunctionAt;
  kept.cPlusPlusSymbolFunctions = from.cPlusPlusSymbolFunctions;
  kept.cPlusPlusSymbolFunctionsByName = from.cPlusPlusSymbolFunctionsByName;
  kept.strings = from.strings;
  kept.stringIndexAt = from.stringIndexAt;
  kept.stringSymbols = from.stringSymbols;
  return kept;
}

/** Derived facts for one freshness interval. Never stores function IR or AST. */
class MetadataCache {
  constructor(readonly binary = new BinaryMetadataCache()) {}

  functionInfo = new Map<number, AnalyzedFunctionInfo[]>();
  functionSummaries = new Map<number, FunctionSummary | undefined>();
  thunkTargets = new Map<number, ThunkTarget | undefined>();
  pureEffectProbes = 0;
  allocationProbes = 0;
  tailReturnProbes = 0;
  rawSignatures = new Map<number, AnalyzedSignature | null>();
  binLang?: string;
  amigaGlobals?: Map<number, string>;
  goFunctions?: Map<number, import("../semantics/Go.ts").GoFunctionFact>;
  goMetadata?: import("../semantics/GoMetadata.ts").GoMetadata | null;
  machOReadOnly?: import("./MachOReadOnly.ts").ReadOnlyRange[];
  swiftWitnesses?: import("./SwiftWitnesses.ts").SwiftWitnessIndex;
  bpfBinary?: boolean;
  dexStringCache = new Map<number, string | undefined>();
  javaClassLoaded = false;
  javaMethodCache = new Map<number, string | undefined>();
  javaStatic = new Map<number, boolean>();
  csharpMethodCache = new Map<number, string | undefined>();
  exceptionHandlers?: ExceptionHandlerInfo[];
  exceptionHandlersByFunction?: Map<number, ExceptionHandlerInfo[]>;
  jniNativeMethodsByAddress?: Map<number, JNINativeMethodFact>;
  signatureCache = new Map<number, AnalyzedSignature | null>();
  hermesBinary?: boolean;
  classFacts?: CPlusPlusClassFact[];
  cPlusPlusFunctions?: Map<number, CPlusPlusFunctionFact | undefined>;
  cPlusPlusFunctionsByName?: Map<string, CPlusPlusFunctionFact>;
  ccRegsCache = new Map<number, any>();
  conventions?: ConventionDatabase;
  namedConventionJson = new Map<string, any>();
  syscallConvention?: SyscallConvention;
  syscallInfoCache?: Map<number, SyscallInfo>;
  esilAccessCache = new Map<number, EsilFunctionAccess | null>();
  callableSigCache = new Map<string, AnalyzedSignature | null>();
  baseTypeSizes?: Map<string, number>;
  stringCache = new Map<
    string,
    { string: string; offset?: number } | null
  >();
  cfStringCache = new Map<number, string | undefined>();
  cfStringSections?: Array<{ start: number; end: number }>;
  binaryPointerWidth?: number;
  objcSelectorCache = new Map<number, string | undefined>();
  objcMethods?: Map<string, string | null>;
  objcOwners?: Map<
    number,
    import("./RadareInterface.ts").ObjectiveCMethod | undefined
  >;
  objcSelectorSections?: Array<{
    name: string;
    start: number;
    end: number;
  }>;
  demangleCache = new Map<string, string | null>();
  nameCache = new Map<number, string | null>();
  typeLinks?: Map<number, string>;
  globalRanges?: GlobalVariableInfo[];
  globals?: Map<number, GlobalVariableInfo>;
  flagCache = new Map<number, FlagInfo | null>();
  swiftSelfRegister?: string;
  comments?: { addr: number; comment: string }[];
  functionTypes: unknown;
  functionTypeMap?: Map<string, AnalyzedSignature>;
  namedFunctionTypes = new Map<string, AnalyzedSignature | null>();
  staleFunctionTypes = new Set<string>();
  typeAliases?: Map<string, string>;
  typeStore?: string;
  functionTypeLinks?: Map<number, string>;
  structs?: { rows: readonly unknown[]; layouts: StructLayouts };
  enums: any;
  enumReverse = new Map<number | string, string>();
  cDeclarations = new Map<string, string>();
  dartPoolCache = new Map<number, DartPoolRef | null>();
  /** ObjectPool base (anal.gp); 0 when unknown, undefined before reading. */
  dartPoolBase: number | undefined = undefined;
  dartFunctions?: Map<number, { name?: string; signature?: string } | null>;
  json = new Map<string, any>();
  hints?: Map<number, AnalysisHint>;
  variableAccesses = new Map<number, Map<number, VariableAccess>>();
  functionVars = new Map<number, FunctionVariableInfo[]>();
  stringByName = new Map<string, string | undefined>();
  commentsByAddress?: Map<number, string>;
  classMethodAddrs?: Set<number>;
  functionComments = new Map<number, Map<number, string>>();
  commentAt = new Map<number, string | undefined>();
  namedTypeSizes?: ReadonlyMap<string, number>;
}

/**
 * Metadata owned by one radare2 session/pipe. Share this context explicitly
 * between clients working in the same invocation. A raw host mutation must
 * invalidate it; a new decompilation invocation starts fresh except for the
 * loader tables, kept while `obj` shows the same bin objects.
 */
export class MetadataContext {
  private current?: MetadataCache = new MetadataCache();
  // loader tables of the last snapshot, kept until the stamp shows the same binary
  private kept?: BinaryMetadataCache;
  private binaryStamp?: string;

  constructor(
    public readonly pipe: Pick<R2Pipe, "cmd" | "fload"> & {
      analysis?: Pick<NativeAnalysis, keyof NativeAnalysis>;
    },
  ) {}

  /** @internal Mutable derived facts; consumers treat returned metadata as read-only. */
  get cache(): MetadataCache {
    this.current ??= new MetadataCache(this.sameBinary());
    return this.current;
  }

  /**
   * Drop all positive, negative, transport and derived metadata snapshots.
   * Loader tables (ij, isj, icj...) stay while the same bin objects are
   * loaded at the same addresses: rereading them made every function of a
   * large dex or binary cost seconds.
   */
  invalidate(): void {
    if (this.current) this.kept = loaderTables(this.current.binary);
    this.current = undefined;
  }

  /**
   * The kept loader tables when no file was opened, closed or rebased since
   * they were read. Checked on first use, so an idle invalidation runs nothing.
   */
  private sameBinary(): BinaryMetadataCache | undefined {
    let stamp: string | undefined;
    try {
      stamp = this.pipe.cmd("obj;e io.va;e bin.demangle;izc");
    } catch {
      stamp = undefined;
    }
    const same = stamp !== undefined && stamp === this.binaryStamp;
    this.binaryStamp = stamp;
    const kept = this.kept;
    this.kept = undefined;
    return same ? kept : undefined;
  }

  /** Retain unrelated type facts when a typed edit has a known scope. */
  invalidateAnalysis(changedPrototypes?: readonly string[]): void {
    const previous = this.cache;
    const next = new MetadataCache(previous.binary);
    this.current = next;
    if (!changedPrototypes) return;

    next.baseTypeSizes = previous.baseTypeSizes;
    next.namedTypeSizes = previous.namedTypeSizes;
    next.structs = previous.structs;
    next.enums = previous.enums;
    next.enumReverse = previous.enumReverse;
    next.typeAliases = previous.typeAliases;

    if (!previous.functionTypeMap) return;
    next.functionTypeMap = previous.functionTypeMap;
    next.staleFunctionTypes = previous.staleFunctionTypes;
    for (const name of changedPrototypes) {
      next.staleFunctionTypes.add(name);
    }
  }

  /** Conservative boundary: only loader tables of an unchanged binary survive it. */
  beginInvocation(): void {
    this.invalidate();
  }
}
