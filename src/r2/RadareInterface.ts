// src/r2/Radare2Interface.ts
// -----------------------------------------------------------------------------
// Defines the Radare2Interface and related data structures for radare2 analysis
// commands exposed via r2pipe. All methods return Promises and work with JSON
// outputs from radare2 commands such as aflj, agfj, drpj, afvj, izj, CCj, etc.
// -----------------------------------------------------------------------------

import type { FunctionAttributes } from "../analysis/FunctionAttributes.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type { RegisterRows } from "../arch/RegisterProfile.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** Unambiguous implementation owner from the runtime method tables. */
export interface ObjectiveCMethod {
  owner: string;
  classAddress: number;
  name: string;
  lang: "objc" | "swift";
}

/**
 * Information about a function as returned by `aflj`.
 */
export interface FunctionInfo {
  reflowInferredName?: boolean;
  /** Function name (e.g. "sym.main") */
  name: string;
  /** Function start address */
  addr: number;
  /** Function size in bytes */
  size: number;
  /** Calling convention identifier */
  callconv: string;
  /** Decoded afij/aflj attrs; optional for synthetic instruction sources. */
  attributes?: FunctionAttributes;
}

/** Raw analysis rows shared by aflj, afij and the native analysis bridge. */
export interface AnalyzedFunctionInfo {
  name: string;
  addr: number;
  size: number;
  callconv?: string;
  callconv_name?: string;
  calltype?: string;
  attrs?: string;
  origin?: string;
  module?: string;
  object?: string;
  stackframe?: number;
  rust?: {
    access?: "public" | "private" | "protected";
    external?: boolean;
    nocall?: boolean;
  };
  file?: string;
  signature?: string;
}

export interface AnalyzedBlockInfo {
  addr: number;
  size?: number;
  jump?: number;
  fail?: number;
  ninstr?: number;
  ops?: InstructionInfo[];
  succs?: number[];
  switch_op?: RawSwitchInfo;
  switchop?: RawSwitchInfo;
}

/** Optional aeafj lists. A missing list is not proof of an empty one. */
export interface EsilFunctionAccess {
  I?: readonly string[];
  R?: readonly string[];
  W?: readonly string[];
  N?: readonly string[];
}

/** Function signatures from afsj or afcfj with language-specific facts. */
export interface AnalyzedSignature {
  ret_reg?: string;
  noreturn?: boolean;
  reflowInferredSignature?: boolean;
  returnType?: string;
  name?: string;
  ret?: string | null;
  return?: string | null;
  argc?: number;
  args?: SignatureArgument[];
  goSignature?: import("../semantics/GoMetadata.ts").GoSignature;
  reflowExactSignature?: boolean;
  reflowNativeSourceSignature?: boolean;
  reflowReturnRegister?: string;
  reflowDisplayName?: string;
  reflowJavaScriptVm?: string;
  reflowAsync?: boolean;
  reflowGenerator?: boolean;
  reflowCSharpSignature?: string;
  reflowCPlusPlusFunction?: string;
  reflowCPlusPlusInstance?: boolean;
}

export interface SignatureArgument {
  loc?: unknown;
  name?: string;
  cc?: string;
  type?: unknown;
}

/** C prototype written back to radare2, without inferred display overlays. */
export interface ExportedFunctionSignature {
  name: string;
  ret: string;
  args: { name: string; type: string }[];
}

export interface RegisterVarargs {
  /** Independent floating bank, or alternatives for the same argument positions. */
  readonly floating: readonly string[];
  readonly sharedPositions: boolean;
  readonly intBits?: number;
  /** Bytes before the first overflow argument at the call site. */
  readonly stackOffset: number;
}

/** Entry storage roles from afcrj or the current function's afchj dyncc. */
export interface FunctionConvention {
  args: string[];
  ret?: string;
  rets?: string[];
  /** One slot per FP result, with width aliases grouped as in afcrj. */
  fprets?: string[];
  self?: string;
  error?: string;
  roles?: Record<string, string>;
  argHomes?: string[][];
  registerVarargs?: RegisterVarargs;
}

/** Raw syscall database evidence, distinct from a libc prototype. */
export interface SyscallInfo {
  name: string;
  argCount: number;
  formats?: string;
  argumentNames?: string[];
}

export interface SyscallConvention {
  returnRegister?: string;
  errorRegister?: string;
  clobberedRegisters?: string[];
  argRegisters: string[];
  bits: number;
  os: string;
  stack?: { register: string; offset: number; stride: number };
}

export interface DisassemblyLine {
  addr: number;
  opcode: string;
}

/** Structured operand facts reported in an instruction's opex payload. */
export interface DecodedOperand {
  /** SIMD vector arrangement and optional indexed element. */
  vas?: string;
  vector_index?: number;
  type?: string;
  kind?: string;
  address?: number;
  byte_length?: number;
  segment?: string;
  access?: string;
  value?: string | number | bigint;
  base?: string;
  /** Address index register or ordinal of an implicit argument. */
  index?: string | number;
  disp?: number;
  offset?: string | number;
  scale?: string | number;
  ptrsize?: string | number;
  refptr?: string | number;
  size?: string | number;
  shift?: { type?: string; value?: string | number };
  rw?: number;
  implicit?: boolean;
  count?: number;
  scaled?: boolean;
  subtract?: boolean;
  writeback?: "pre" | "post";
  forwarded?: { slot: number; result: number };
  /** First and last execution cycles, with a second range for a register pair. */
  cycles?: [number, number];
  high_cycles?: [number, number];
}

export interface PacketSlot {
  mnemonic: string;
  type: string;
  bits: [number, number][];
  operands?: DecodedOperand[];
  unit?: string;
  crosspath?: number;
  duplex?: boolean;
  predicate?: {
    reg: string;
    condition?: string;
    negated?: boolean;
    new?: boolean;
  };
  jump?: number;
  fail?: number;
  delay_cycles?: number;
  nop_cycles?: number;
}

export interface DecodedOperandDetails {
  flags_read?: string[];
  flags_write?: string[];
  flags_undefined?: string[];
  packet?: { version: number; modeled: boolean; slots: PacketSlot[] };
  simt?: {
    predicate: string;
    target_predicate?: string;
    space?: string;
    uniform?: { reg: string; rw: number };
    schedule: {
      raw: number;
      stall: number;
      yield_bit: number;
      write_barrier: number;
      read_barrier: number;
      wait_mask: number;
      reuse_mask: number;
    };
  };
  operands?: DecodedOperand[];
  cc?: string;
  modeled?: boolean;
  external?: boolean;
  microaddr?: number;
  raw?: string;
  immediate?: boolean;
}

export type VariableReference = string | { base?: string; offset?: number };

export interface AnalysisHint {
  enum?: string;
  nword?: number;
  ret?: number;
  stackframe?: number;
}

export interface VariableAccess {
  source: "afvxj" | "axvj";
  reads: string[];
  writes: string[];
}

export interface FunctionVariableInfo {
  reflowInferredType?: boolean;
  name: string;
  type?: string;
  kind?: string;
  ref?: VariableReference;
}

export interface GlobalVariableInfo {
  addr: number;
  name: string;
  /** Storage size in bytes. */
  size: number;
  type: string;
}

export interface FlagInfo {
  name: string;
  realname?: string;
  addr?: number;
  size?: number;
}

export interface LoaderString {
  vaddr: number;
  string: string;
  size?: number;
  length?: number;
}

export interface InstructionReference {
  type?: string;
  addr?: number;
}

/**
 * Information about a single instruction in a basic block.
 */
export interface InstructionInfo {
  id?: number;
  regs_read?: string[];
  regs_write?: string[];
  /** Encoded instruction bytes and their decoded length. */
  bytes?: string;
  size?: number;
  /** Instruction address */
  addr: number;
  /** Address immediately after this instruction */
  endAddr?: number;
  /** Opcode mnemonic (e.g. "mov", "add") */
  opcode?: string;
  /** Operand strings (e.g. registers, immediates) */
  operands?: string[];
  /** ESIL string for this instruction, if available */
  esil?: string;
  /** Number of architectural delay-slot instructions, when decoded by r2. */
  delay?: number;
  offset?: number;
  mnemonic?: string;
  disasm?: string;
  type?: string;
  direction?: string;
  cond?: string;
  opex?: DecodedOperandDetails;
  jump?: number;
  fail?: number;
  ptr?: number;
  ptrsize?: number;
  refs?: InstructionReference[];
  immbase?: number;
  nword?: number;
  val?: number;
  reg?: string;
}

export type CFGConfidence = "high" | "medium" | "low";

export type CFGProvenance =
  | "r2-agfj"
  | "r2-afbj"
  | "exception-handler"
  | "r2-switch-op"
  | "arm64-jump-table"
  | "linear-materialized"
  | "near-branch-repair"
  | "fallthrough";

export interface CFGEdgeInfo {
  target: number;
  confidence: CFGConfidence;
  provenance: CFGProvenance[];
}

/**
 * A basic block in a function CFG as returned by `agfj`.
 */
export interface BasicBlockInfo {
  /** Start address of the block */
  addr: number;
  /** Block size in bytes, when known. */
  size?: number;
  /** List of instructions in the block */
  ops: InstructionInfo[];
  /** Successor block start addresses */
  succs: number[];
  /** Raw jump target from radare2, if present. */
  jump?: number;
  /** Raw fail/fallthrough target from radare2, if present. */
  fail?: number;
  /** Switch/jump-table metadata from radare2, if available */
  switchOp?: SwitchInfo;
  /** Raw radare2 switch metadata before switch recovery normalizes it. */
  rawSwitchOp?: RawSwitchInfo;
  /** Where this block/fact came from. */
  provenance?: CFGProvenance[];
  /** Confidence/provenance for synthesized or repaired CFG edges. */
  edgeProvenance?: CFGEdgeInfo[];
}

/** Field spellings used by different agfj/afbj switch emitters. */
export interface RawSwitchInfo {
  addr?: number;
  min_val?: number;
  minval?: number;
  minVal?: number;
  max_val?: number;
  maxval?: number;
  maxVal?: number;
  def_val?: number;
  defval?: number;
  defaultAddr?: number;
  daddr?: number;
  dsize?: number;
  baddr?: number;
  amount?: number;
  tableAddr?: number;
  tableElemSize?: number;
  tableBase?: number;
  tableCount?: number;
  cases?: Partial<SwitchCaseInfo>[];
}

export interface SwitchCaseInfo {
  addr: number;
  value: number;
  jump: number;
}

/** ARM64 range check, verified index and instructions computing the target. */
export interface CheckedSwitchIndex {
  selector: string;
  guard: number;
  setup: number[];
}

export interface SwitchInfo {
  checkedIndex?: CheckedSwitchIndex;
  addr: number;
  minVal: number;
  maxVal: number;
  defaultAddr?: number;
  cases: SwitchCaseInfo[];
  confidence?: CFGConfidence;
  provenance?: CFGProvenance[];
  /** Jump-table address (r2 switchop daddr, when the emitter provides it). */
  tableAddr?: number;
  /** Jump-table element size in bytes (r2 switchop dsize). */
  tableElemSize?: number;
  /** Element base value added to table entries (r2 switchop baddr). */
  tableBase?: number;
  /** Case count as analyzed by r2 (switchop amount). */
  tableCount?: number;
}

/**
 * Control-flow graph of a function.
 */
export interface FunctionCFG {
  attributes?: FunctionAttributes;
  /** Array of basic block descriptors */
  blocks: BasicBlockInfo[];
  /** Exception regions reported by the binary loader (`iwj`). */
  exceptionHandlers?: ExceptionHandlerInfo[];
}

/** Standard r2 try/catch metadata, normalized from `iwj`. */
export interface ExceptionHandlerInfo {
  index: number;
  source: number;
  from: number;
  to: number;
  handler: number;
  filter: number;
  kind?: "catch" | "cleanup" | "filter";
  typeFilter?: number;
  type?: string;
  catchAll?: boolean;
}

/** Descriptor-backed native method recovered from a JNINativeMethod table. */
export interface JNINativeMethodFact {
  tableIndex: number;
  methodIndex: number;
  tableAddr?: number;
  recordAddr?: number;
  functionAddr: number;
  name: string;
  descriptor: string;
  definition?: string;
  jniDefinition?: string;
  receiverType?: string;
  analysisName?: string;
}

/**
 * Generic interface for interacting with radare2 via r2pipe.
 * Each method corresponds to a radare2 analysis or query command.
 */
export interface Radare2Interface {
  /**
   * Explicitly run global analysis (`aaa`). Decompilation never calls this.
   */
  analyzeAll(): void;

  /**
   * List all functions in the binary (`aflj`).
   */
  getFunctions(): FunctionInfo[];

  /** Exact entry preferred among functions containing the address (`afij`). */
  getFunctionAt?(addr: number): FunctionInfo | undefined;
  getFunctionSummary?(addr: number): FunctionSummary | undefined;
  /** Does the default C ABI put every unnamed argument on the stack? */
  variadicOnStack?(): boolean | undefined;
  /** Incoming references verified against a decoded direct call's target. */
  getIncomingDirectCallsAt?(addr: number, requireAll?: boolean): number[];

  /** Typed export operations skip unchanged values and invalidate editable metadata. */
  setFunctionName?(addr: number, name: string): string | void;
  setFunctionSignature?(
    addr: number,
    signature: ExportedFunctionSignature,
  ): void;
  setFunctionVariableType?(addr: number, name: string, type: string): void;
  setComment?(addr: number, text: string): void;

  /**
   * Fetch the control-flow graph of a function (`agfj @ addr`).
   * @param addr Function start address.
   */
  getFunctionCFG(addr: number): FunctionCFG;

  /** Exception regions owned by the function at `addr` (`iwj`). */
  getExceptionHandlers?(addr: number): ExceptionHandlerInfo[];

  /**
   * Fetch raw analyzed instructions at an address (`aoj count @ addr`).
   */
  getOpsAt?(addr: number, count: number): InstructionInfo[];
  /** Instructions immediately preceding a call, within its unique basic block. */
  getCallSetupAt?(addr: number, count: number): InstructionInfo[];

  /**
   * Fetch bytes as a hexadecimal string (`p8 size @ addr`).
   */
  readHex?(addr: number, size: number): string;

  /** Live pointer-table read (`pv<width>j count`); not retained as metadata. */
  readPointerTable?(
    addr: number,
    width: number,
    count: number,
  ): Array<{ value: number }>;

  /** Exact global declaration from avgj. */
  getGlobalAt?(addr: number): GlobalVariableInfo | undefined;

  /** Global or linked storage containing a byte address. */
  getGlobalContaining?(addr: number): GlobalVariableInfo | undefined;

  /** Selected nearest-flag metadata (`fdj`), including its actual address. */
  getFlagAt?(addr: number): FlagInfo | null | undefined;
  getHardwareRegisterAt?(
    addr: number,
    bits: number,
  ): import("../semantics/Hardware.ts").HardwareRegister | undefined;

  getSwiftSelfRegister?(): string;

  /**
   * Read a function's existing signature (`afsj @ addr`), without inference.
   */
  getFunctionSignature?(addr: number): AnalyzedSignature | null | undefined;

  /** Recover the descriptor-backed JNI method fact for a native address. */
  getJNINativeMethodFact?(addr: number): JNINativeMethodFact | undefined;

  /** Imported Swift protocol requirements implemented at this address. */
  getSwiftWitnesses?(
    addr: number,
  ): readonly import("./SwiftWitnesses.ts").SwiftWitness[];

  /** Local witness roles that carry no source signature. */
  getSwiftProtocolSlots?(
    addr: number,
  ): readonly import("./SwiftProtocolSlots.ts").SwiftProtocolSlot[];

  /** Raw (mangled) symbol name at an address, e.g. `_$s4main...F`. */
  getMangledNames?(addr: number): readonly string[];
  getMangledName?(addr: number): string | undefined;

  /** Exact DEX method name at an address, including its JVM descriptor. */
  getJavaMethodAt?(addr: number): string | undefined;
  getJavaStaticAt?(addr: number): boolean | undefined;

  /** Loader-reported source language of the binary (`ij` bin.lang). */
  getBinLang?(): string;
  /** Active decoder, including manual architecture overrides. */
  getArchitecture?(): string;
  /** ARM program entry confirmed by the initial stack and exception vectors. */
  isSignalHandler?(addr: number): boolean;
  isArmResetEntry?(addr: number): boolean;

  /** Global flags including amiga.* library slots, undefined outside Amiga Hunk input. */
  getAmigaGlobals?(): ReadonlyMap<number, string> | undefined;

  /** Raw bytes at an address, for bytecode payload tables. */
  getGoFunctionAt?(
    addr: number,
  ): import("../semantics/Go.ts").GoFunctionFact | undefined;
  getGoSignature?(
    addr: number,
  ): import("../semantics/GoMetadata.ts").GoSignature | undefined;
  getCallConventionRegs?(
    addr: number,
  ):
    | FunctionConvention
    | null
    | undefined;
  getGoTypeAt?(
    addr: number,
  ): import("../semantics/GoMetadata.ts").GoType | undefined;
  isProfileCounter?(addr: number): boolean;
  readReadOnlyBytes?(addr: number, length: number): number[] | undefined;
  readBytes?(addr: number, length: number): number[] | undefined;
  usesArmHardFloat?(): boolean;
  usesAmd64FsTls?(): boolean;
  isGnuLibcImport?(addr: number, name: string): boolean;
  getByteOrder?(): "little" | "big" | undefined;

  /** Exact CLR method name at an address, including named source types. */
  getCSharpMethodAt?(addr: number): string | undefined;

  /** Value of the IL2CPP string literal whose slot lives at `slot`. */
  getIl2CppStringLiteral?(slot: number): string | undefined;

  /** Demangler and RTTI-backed C++ function/method metadata. */
  getCPlusPlusFunctionAt?(
    addr: number,
  ): import("../semantics/CPlusPlusTypes.ts").CPlusPlusFunctionFact | undefined;

  /** Resolve a C++ call target from an r2 flag/demangled spelling. */
  findCPlusPlusFunction?(
    name: string,
  ): import("../semantics/CPlusPlusTypes.ts").CPlusPlusFunctionFact | undefined;

  /** Merged `icj` + `aclj` C++ hierarchy and vtable facts. */
  getClassFacts?(): import("../semantics/CPlusPlusTypes.ts").CPlusPlusClassFact[];

  /**
   * Fetch r2's static ESIL access facts for a function (`aeafj @ addr`).
   */
  getEsilFunctionAccess?(addr: number): EsilFunctionAccess | null;

  /** Fetch a callee's prototype via `afcfj <name>`. */
  getCallableSignature?(
    name: string,
    address?: number,
  ): AnalyzedSignature | null | undefined;

  /** Base-type table from the r2 type DB (`tj`): name -> size in bits. */
  getBaseTypeSizes?(): Map<string, number>;

  /** Named sizes and parsed layouts owned by this metadata context. */
  getNamedTypeSizes?(): ReadonlyMap<string, number>;
  parseCType?(type: unknown): import("../ir/IR.ts").TypeInfo | undefined;
  getStructLayouts?(): import("../types/StructLayout.ts").StructLayouts;

  /**
   * Retrieve the register profile (`drpj`).
   * Contains alias_info and reg_info arrays.
   */
  getRegisterProfile(): Partial<RegisterRows> | undefined;

  /** Independent architecture model for a function's calling convention. */
  createArchModel?(profile?: unknown, convention?: string): ArchModel;

  /** Configuration and optional capture for the current invocation. */
  getExternalFacts?(): import("../analysis/ExternalFacts.ts").ExternalFacts;
  /** Legacy input for hosts supplying only register assumptions. */
  getFixedRegisterValues?(): ReadonlyMap<string, bigint>;

  /**
   * Fetch function-local variables and types (`afvj @ addr`).
   * @param addr Function start address.
   */
  getFunctionVars(addr: number): FunctionVariableInfo[];
  getAnalysisHints?(): ReadonlyMap<number, AnalysisHint>;
  /** Variable reads and writes by instruction address (afvxj or axvj). */
  getVariableAccesses?(addr: number): ReadonlyMap<number, VariableAccess>;

  /** Register carrying the syscall number (profile role `SN`), if any. */
  getSyscallNumberRegister?(): string | undefined;

  /** Argument registers of the platform syscall convention, in order. */
  getSyscallArgRegisters?(): string[];

  getSyscallConvention?(): SyscallConvention;

  /** Raw syscall metadata from `asj`, independent of live debugger state. */
  getSyscallInfo?(
    num: number,
  ): SyscallInfo | undefined;

  /**
   * List all strings found in the binary (`izj`).
   */
  getStrings(): LoaderString[];
  getStringByName?(sym: string): string | undefined;
  isDartSnapshot?(): boolean;
  getDartMethod?(addr: number): DartMethod | undefined;
  getDartFunction?(
    addr: number,
  ): { name?: string; signature?: string } | undefined;
  resolveDartPoolRef?(
    offset: number,
  ): { kind: string; name: string } | undefined;

  /**
   * Get the string at a specific address (if any), returning JSON similar to `psj`.
   */
  getDexStringAt?(addr: number): string | undefined;
  getStringAt?(
    addr: number,
    byteLength?: number,
  ): { string: string; offset?: number } | null;

  /** Resolve a constant CoreFoundation string object to its text. */
  getCFStringAt?(addr: number): string | undefined;

  /** The relocation symbol name at an exact address (`reloc.__stack_chk_guard`). */
  getRelocNameAt?(addr: number): string | undefined;

  /** Forwarding target of a `__stubs` veneer (`Counter::advance__`). */
  resolveStubTarget?(addr: number): string | undefined;

  /** Resolve an address in Mach-O Objective-C selector metadata. */
  getObjCSelectorAt?(addr: number): string | undefined;
  /** null means conflicting or unreadable local method types. */
  getObjCMethodEncoding?(selector: string): string | null | undefined;
  getObjCMethodAt?(addr: number): ObjectiveCMethod | undefined;
  isObjCSuperRef?(slot: number, classAddress: number): boolean;

  /**
   * Try to resolve a symbol/flag name at an address (fd. / isq.).
   */
  getNameAt?(addr: number): string | null;

  /**
   * Retrieve comments (`CCj`).
   */
  getComments(): { addr: number; comment: string }[];

  getCommentMap?(): ReadonlyMap<number, string>;

  /** Comments inside the function at `addr` (`CCfj`). */
  getFunctionCommentMap?(addr: number): ReadonlyMap<number, string>;

  /**
   * Fetch function type metadata via 'tfj' (JSON) or raw C via 'tfc'.
   */
  getFunctionTypesJson(): unknown;
  getFunctionTypesC(): string;

  /** Lookup a function type by name (using loaded tfj). */
  getFunctionType?(name: string | number): AnalyzedSignature | null | undefined;

  /** Exact imported typedef declaration; unavailable metadata stays unknown. */
  getTypeAlias?(name: string): string | undefined;

  /** Lookup an enum name for a numeric value, if known. */
  getEnumNameForValue?(value: number | bigint): string | undefined;

  /** Return current seek/offset as a number if available. */
  getCurrentOffset?(): number | null;

  /**
   * Fetch struct definitions via 'tsj' (JSON) or 'tsc' (C declarations).
   */
  getStructsJson(): unknown;
  getStructsC(): string;

  /**
   * Fetch enum definitions via 'tej' (JSON) or 'tec' (C declarations).
   */
  getEnumsJson(): any;
  getEnumsC(): string;
}

/** Unambiguous owner of one r2flutter entry, with a checked field layout. */
export interface DartField {
  name: string;
  offset: number;
  bytes: number;
}
export interface DartMethod {
  library?: string;
  owner: string;
  name: string;
  kind: string;
  field?: DartField;
  instanceFields?: ReadonlyMap<number, DartField>;
}
