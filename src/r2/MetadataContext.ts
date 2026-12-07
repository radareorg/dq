import type { R2Pipe } from "../r2pipe.ts";
import type { DartPoolRef } from "./Radare2Client.ts";
import type {
  CPlusPlusClassFact,
  CPlusPlusFunctionFact,
} from "../semantics/CPlusPlusTypes.ts";
import type {
  ExceptionHandlerInfo,
  JNINativeMethodFact,
  SyscallConvention,
  SyscallInfo,
} from "./RadareInterface.ts";
import type { StructLayouts } from "../structurer/TypedMemoryAccess.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type { ThunkTarget } from "../analysis/Thunk.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** Loader/profile tables unaffected by typed name, prototype, variable or comment edits. */
class BinaryMetadataCache {
  json = new Map<string, any>();
  dartMetadataAvailable?: boolean;
  dartRegisterProfile?: unknown;
  registerModel?: { profile: unknown; model: ArchModel };
  mangledMap?: Map<number, string>;
  symbolNames?: Map<number, string> | null;
  cPlusPlusSymbols?: Map<number, any>;
}

/** Derived facts for one freshness interval. Never stores function IR or AST. */
class MetadataCache {
  constructor(readonly binary = new BinaryMetadataCache()) {}

  functionInfo = new Map<number, any[]>();
  functionSummaries = new Map<number, FunctionSummary | undefined>();
  thunkTargets = new Map<number, ThunkTarget | undefined>();
  pureEffectProbes = 0;
  rawSignatures = new Map<number, any>();
  binLang?: string;
  goFunctions?: Map<number, import("../semantics/Go.ts").GoFunctionFact>;
  goMetadata?: import("../semantics/GoMetadata.ts").GoMetadata | null;
  machOReadOnly?: import("./MachOReadOnly.ts").ReadOnlyRange[];
  bpfBinary?: boolean;
  dexStringCache = new Map<number, string | undefined>();
  javaMethodCache = new Map<number, string | undefined>();
  csharpMethodCache = new Map<number, string | undefined>();
  exceptionHandlers?: ExceptionHandlerInfo[];
  exceptionHandlersByFunction?: Map<number, ExceptionHandlerInfo[]>;
  jniNativeMethodsByAddress?: Map<number, JNINativeMethodFact>;
  signatureCache = new Map<number, any>();
  hermesBinary?: boolean;
  classFacts?: CPlusPlusClassFact[];
  cPlusPlusFunctions?: Map<number, CPlusPlusFunctionFact>;
  cPlusPlusFunctionsByName?: Map<string, CPlusPlusFunctionFact>;
  ccRegsCache = new Map<number, any>();
  namedConventionJson = new Map<string, any>();
  syscallNumReg?: string | null;
  syscallConvention?: SyscallConvention;
  syscallInfoCache?: Map<number, SyscallInfo>;
  esilAccessCache = new Map<number, any>();
  callableSigCache = new Map<string, any>();
  baseTypeSizes?: Map<string, number>;
  strings?: { vaddr: number; string: string }[];
  stringCache = new Map<
    string,
    { string: string; offset?: number } | null
  >();
  cfStringCache = new Map<number, string | undefined>();
  cfStringSections?: Array<{ start: number; end: number }>;
  binaryPointerWidth?: number;
  objcSelectorCache = new Map<number, string | undefined>();
  objcSelectorSections?: Array<{
    name: string;
    start: number;
    end: number;
  }>;
  demangleCache = new Map<string, string | null>();
  relocNameCache?: Map<number, string>;
  nameCache = new Map<number, string | null>();
  flagCache = new Map<number, any>();
  swiftSelfRegister?: string;
  comments?: { addr: number; comment: string }[];
  functionTypes: any;
  functionTypeMap?: Map<string, any>;
  staleFunctionTypes = new Set<string>();
  typeAliases?: Map<string, string>;
  typeStore?: string;
  functionTypeLinks?: Map<number, string>;
  structs: any;
  enums: any;
  enumReverse = new Map<number | string, string>();
  cDeclarations = new Map<string, string>();
  dartPoolCache = new Map<number, DartPoolRef | null>();
  /** ObjectPool base (anal.gp); 0 when unknown, undefined before reading. */
  dartPoolBase: number | undefined = undefined;
  dartSigs: Map<number, string> | null = null;
  json = new Map<string, any>();
  functionVars = new Map<number, any[]>();
  stringsByAddress?: Map<
    number,
    Array<{ vaddr: number; string: string; size?: number; length?: number }>
  >;
  commentsByAddress?: Map<number, string>;
  namedTypeSizes?: ReadonlyMap<string, number>;
  structLayouts?: StructLayouts;
}

/**
 * Metadata owned by one radare2 session/pipe. Share this context explicitly
 * between clients working in the same invocation. A raw host mutation must
 * invalidate it; a new decompilation invocation always starts fresh until
 * reliable host revision stamps become available.
 */
export class MetadataContext {
  private current = new MetadataCache();

  constructor(public readonly pipe: Pick<R2Pipe, "cmd" | "fload">) {}

  /** @internal Mutable derived facts; consumers treat returned metadata as read-only. */
  get cache(): MetadataCache {
    return this.current;
  }

  /** Drop all positive, negative, transport and derived metadata snapshots. */
  invalidate(): void {
    this.current = new MetadataCache();
  }

  /** Retain unrelated type facts when a typed edit has a known scope. */
  invalidateAnalysis(changedPrototypes?: readonly string[]): void {
    const previous = this.current;
    const next = new MetadataCache(previous.binary);
    this.current = next;
    if (!changedPrototypes) return;

    next.baseTypeSizes = previous.baseTypeSizes;
    next.namedTypeSizes = previous.namedTypeSizes;
    next.structs = previous.structs;
    next.structLayouts = previous.structLayouts;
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

  /** Conservative boundary: arbitrary host edits between invocations are unobservable. */
  beginInvocation(): void {
    this.invalidate();
  }
}
