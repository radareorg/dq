// src/ir/IR.ts
// -----------------------------------------------------------------------------

import {
  type BitSize,
  IRConstant,
  type IROperand,
  IRRegister,
  TypeInfo,
} from "./Operands.ts";
import {
  type AddressSemantics,
  type IntegerSemantics,
  integerSemantics,
} from "./IntegerSemantics.ts";
import type { AstNode, CallExpr, ExprNode } from "../ast/HighLevelAST.ts";
import type { GoSignature } from "../semantics/GoMetadata.ts";
import { NO_FUNCTION_ATTRIBUTES } from "../analysis/FunctionAttributes.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type {
  CheckedSwitchIndex,
  DecodedOperandDetails,
  FunctionConvention,
  InstructionReference,
  VariableReference,
} from "../r2/RadareInterface.ts";

export { type BitSize, IRConstant, type IROperand, IRRegister, TypeInfo };

//  INTERMEDIATE REPRESENTATION (IR) LAYER
// -----------------------------------------------------------------------------
//  Defines the core IR data structures: operands, expressions, instructions,
//  basic blocks, functions, and utilities (pretty-printing, visitor, (de)serialization).
// -----------------------------------------------------------------------------

/** Address type (in bytes) */
export type Addr = number;

/** Coarse opcode enumeration for IR instructions */
export enum IROpcode {
  Nop = "nop",
  Assign = "assign",
  Add = "add",
  Sub = "sub",
  Mul = "mul",
  Div = "div",
  Mod = "mod",
  And = "and",
  Or = "or",
  Xor = "xor",
  Shl = "shl",
  Shr = "shr",
  Cmp = "cmp",
  Jmp = "jmp",
  CJmp = "cjmp",
  Call = "call",
  Ret = "ret",
  Trap = "trap",
  Cmov = "cmov",
  Invalid = "invalid",
}

/** Memory reference operand (base + index*scale + offset) */
export type MemorySizeUnit = "bits" | "bytes";

export class IRMemoryRef implements IROperand {
  /** Exact symbol for this storage location. */
  symbol?: string;
  hardwareRegister?: import("../semantics/Hardware.ts").HardwareRegister;
  constructor(
    public base?: IRRegister,
    public offset = 0,
    public index?: IRRegister,
    public scale = 1,
    public size?: BitSize,
    public typeInfo?: TypeInfo,
    /** Unit of `size`; raw ESIL/opex widths are byte counts. */
    public sizeUnit: MemorySizeUnit = "bits",
    public addressMask?: number | bigint,
    public address: AddressSemantics = {
      bits: base?.size ?? 64,
      unit: "bytes",
    },
    /** Sign-extend this many index bits before applying the scale. */
    public indexSignedBits?: number,
  ) {}
  toString(): string {
    const parts: string[] = [];
    if (this.base) parts.push(this.base.toString());
    if (this.index) {
      const index = this.indexSignedBits
        ? "(" + this.index + " signext " + this.indexSignedBits + ")"
        : this.index.toString();
      parts.push(`${index}*${this.scale}`);
    }
    let expr = parts.join(" + ");
    if (this.offset) {
      const off = "0x" + this.offset.toString(16);
      expr = expr ? `${expr} + ${off}` : off;
    }
    if (this.addressMask !== undefined) {
      expr = `(${expr}) & ${this.addressMask}`;
    }
    return expr ? `*(${expr})` : "*()";
  }
}

// -----------------------------------------------------------------------------
//  EXPRESSIONS
// -----------------------------------------------------------------------------
/** Base class for IR expressions (from ESIL or derived) */
export abstract class IRExpression {
  /** Authoritative machine arithmetic; inferred C types must not replace it. */
  integer?: IntegerSemantics;
  address?: AddressSemantics;
  abstract toString(): string;
}

/** A source value established by a language ABI adapter, frozen at its producer. */
export class SourceValueExpression extends IRExpression {
  constructor(
    public value: ExprNode,
    public sourceNames: readonly string[] = [],
  ) {
    super();
  }
  toString(): string {
    return `source(${this.value.toString()})`;
  }
}

/** Source literals with no integer representation. Missing evidence uses UnknownValueExpression. */
export type NullishKind = "null" | "undefined";
export class NullishExpression extends IRExpression {
  constructor(public readonly literalKind: NullishKind) {
    super();
  }
  toString(): string {
    return this.literalKind;
  }
}

/** Constant expression */
export class ConstantExpression extends IRExpression {
  constructor(public constant: IRConstant) {
    super();
    if (
      constant.size > 0 && constant.size <= 128 &&
      (typeof constant.value === "bigint" ||
        Number.isInteger(constant.value)) &&
      !/^(?:float|double)$/.test(constant.typeInfo?.name ?? "")
    ) {
      this.integer = integerSemantics(constant.size);
    }
  }
  toString(): string {
    return this.constant.toString();
  }
}

/** Register expression */
export class RegisterExpression extends IRExpression {
  constructor(public register: IRRegister) {
    super();
    if (
      register.size > 0 && register.size <= 128 &&
      !/^(?:float|double)$/.test(register.typeInfo?.name ?? "")
    ) {
      this.integer = integerSemantics(register.size);
    }
  }
  toString(): string {
    return this.register.toString();
  }
}

/** Keep wide immediates exact, including values wrapped by a lifted expression. */
export function operandLiteral(op?: IROperand): number | bigint | undefined {
  if (!op || typeof op !== "object") return;
  const value = "value" in op
    ? op.value
    : "constant" in op && op.constant && typeof op.constant === "object" &&
        "value" in op.constant
    ? op.constant.value
    : undefined;
  if (typeof value === "number" || typeof value === "bigint") return value;
}

/** Operand identity must never depend on the expression's printed text. */
export function operandName(op?: IROperand): string | undefined {
  if (!op || typeof op !== "object") return;
  if ("name" in op && typeof op.name === "string") return op.name;
  if (
    "register" in op && op.register && typeof op.register === "object" &&
    "name" in op.register && typeof op.register.name === "string"
  ) {
    return op.register.name;
  }
}

/** Only these references can be identified by a base register and a displacement. */
export function hasFixedBaseOffset(
  ref: IRMemoryRef,
): ref is IRMemoryRef & { base: IRRegister } {
  return !!ref.base && !ref.index && ref.addressMask === undefined &&
    Number.isSafeInteger(ref.offset);
}

/** Lifted assignments can also carry a bare memory operand. */
export function memoryReference(
  value: IRExpression | IROperand,
): IRMemoryRef | undefined {
  return value instanceof MemoryExpression
    ? value.memref
    : value instanceof IRMemoryRef
    ? value
    : undefined;
}

/** Normalize ESIL byte counts and native IR bit widths at the point of use. */
export function memoryBitWidth(ref: IRMemoryRef): number | undefined {
  return ref.size === undefined
    ? undefined
    : ref.size * (ref.sizeUnit === "bytes" ? 8 : 1);
}

/** Memory load expression */
export class MemoryExpression extends IRExpression {
  constructor(public memref: IRMemoryRef) {
    super();
    const bits = memoryBitWidth(memref);
    if (bits && bits <= 128) this.integer = integerSemantics(bits);
  }
  toString(): string {
    return this.memref.toString();
  }
}

/** Unary operation expression */
export class UnaryOpExpression extends IRExpression {
  constructor(
    public op: string,
    public operand: IRExpression,
    integer?: IntegerSemantics,
    public floating?: 32 | 64,
  ) {
    super();
    this.integer = integer;
  }
  toString(): string {
    const op = this.floating ? `F${this.floating}${this.op}` : this.op;
    return `(${op}${this.operand.toString()})`;
  }
}

/** Binary operation expression */
export class BinaryOpExpression extends IRExpression {
  constructor(
    public op: string,
    public left: IRExpression,
    public right: IRExpression,
    integer?: IntegerSemantics,
    /** true for raw ESIL floats, a width for recovered scalar C values. */
    public floating?: true | 32 | 64,
  ) {
    super();
    this.integer = integer;
  }
  toString(): string {
    const op = this.floating === true
      ? `F${this.op}`
      : this.floating
      ? `F${this.floating}${this.op}`
      : this.op;
    return `(${this.left.toString()} ${op} ${this.right.toString()})`;
  }
}

/** Assignment expression (dst = src) */
export class AssignExpression extends IRExpression {
  constructor(
    public dst: IRExpression,
    public src: IRExpression,
  ) {
    super();
  }

  toString(): string {
    const d = this.dst.toString();
    return `${d} = ${this.src.toString()}`;
  }
}

export class ConditionalExpression extends IRExpression {
  constructor(
    public condition: IRExpression,
    public whenTrue: IRExpression,
    public whenFalse: IRExpression,
  ) {
    super();
  }

  toString(): string {
    return `(${this.condition.toString()} ? ${this.whenTrue.toString()} : ${this.whenFalse.toString()})`;
  }
}

/**
 * A machine instruction whose effects occur only when `condition` selects
 * their branch. Unlike ConditionalExpression, this node represents ordered
 * side effects, not a value-producing ternary expression.
 */
export class ConditionalEffectExpression extends IRExpression {
  constructor(
    public condition: IRExpression,
    public whenTrue: IRExpression[],
    public whenFalse: IRExpression[] = [],
  ) {
    super();
  }

  toString(): string {
    const branch = (effects: IRExpression[]): string =>
      effects.map((effect) => effect.toString()).join("; ");
    const otherwise = this.whenFalse.length > 0
      ? ` else { ${branch(this.whenFalse)} }`
      : "";
    return `if (${this.condition.toString()}) { ${
      branch(this.whenTrue)
    } }${otherwise}`;
  }
}

/** Preserve an ESIL conversion instead of pretending that it is an identity. */
export class ConversionExpression extends IRExpression {
  constructor(
    public operation: string,
    public value: IRExpression,
    public size?: IRExpression,
  ) {
    super();
  }

  toString(): string {
    const args = this.size
      ? `${this.value.toString()}, ${this.size.toString()}`
      : this.value.toString();
    return `${this.operation}(${args})`;
  }
}

/** An observable CPU operation, rendered as an intrinsic rather than an ABI call. */
export class SystemEffectExpression extends IRExpression {
  constructor(
    public architecture: "arm" | "v850" | "stm8" | "control" | "amducode",
    public operation:
      | "read-ipsr"
      | `${"read" | "write"}-${"primask" | "basepri" | "faultmask"}`
      | "isb"
      | "dmb"
      | "dsb"
      | "rom-jump"
      | "complete"
      | "irq-disable"
      | "irq-enable"
      | "trap"
      | "syscall"
      | "reti"
      | "eiret"
      | "feret"
      | "iret"
      | "indirect-jump",
    public clobbers: readonly string[] | "all",
    public operands: IRExpression[] = [],
    public output?: IRRegister,
  ) {
    super();
  }

  get intrinsic(): string {
    return `__reflow_${this.architecture}_${this.operation.replace(/-/g, "_")}`;
  }

  get terminates(): boolean {
    if (this.operation === "rom-jump" || this.operation === "complete") {
      return true;
    }
    if (this.operation === "trap") return this.architecture === "control";
    return ["reti", "eiret", "feret", "iret", "indirect-jump"].includes(
      this.operation,
    );
  }

  toString(): string {
    return `${this.intrinsic}(${
      this.operands.map((operand) => operand.toString()).join(", ")
    })`;
  }
}

/**
 * A visible, conservative barrier for an instruction whose machine effects
 * could not be lifted completely. Understood fragments are diagnostics only;
 * they must never be treated as the instruction's authoritative semantics.
 */
export class UnknownEffectExpression extends IRExpression {
  constructor(
    public reason: string,
    public tokens: string[] = [],
    public source?: string,
  ) {
    super();
  }

  toString(): string {
    const tokens = this.tokens.length > 0 ? ` [${this.tokens.join(", ")}]` : "";
    return `unknown_effect(${this.reason}${tokens})`;
  }
}

/** No lift exists for this decoded instruction. Its effects remain opaque. */
export class UnimplementedExpression extends UnknownEffectExpression {
  override toString(): string {
    return `unimplemented(${this.reason})`;
  }
}

/** A missing input to a known operation, without an implied state change. */
export class UnknownValueExpression extends IRExpression {
  constructor(public reason: string, public addr: number) {
    super();
  }

  toString(): string {
    return `unknown_value(${this.reason} at 0x${this.addr.toString(16)})`;
  }
}

/**
 * A value whose producer is known at the source level but has no useful
 * machine semantics: a Dalvik `new-instance`, `const-string` or `instance-of`
 * writes a reference or a truth value that ESIL can only approximate with a
 * table index. The tag and descriptor describe the source-level fact; the
 * operands are the machine inputs so dataflow keeps them live. Constant
 * propagation must never fold through this node.
 */
export class OpaqueValueExpression extends IRExpression {
  /** Distinct producers (e.g. two allocations) can have identical inputs. */
  readonly producer = Symbol();
  constructor(
    public tag: string,
    public descriptor: string,
    public operands: IRExpression[] = [],
    /** Frontend-specific payload address (e.g. a string_data_item). */
    public payload?: number,
  ) {
    super();
  }

  toString(): string {
    const args = this.operands.map((operand) => operand.toString());
    if (this.descriptor) args.unshift(this.descriptor);
    return `${this.tag}(${args.join(", ")})`;
  }
}

// -----------------------------------------------------------------------------
//  INSTRUCTIONS
// -----------------------------------------------------------------------------
export class IRInstruction {
  /** An x86 LOCK operation is an indivisible update and a memory barrier. */
  lockedRmw?: "add" | "sub" | "and" | "or" | "xor";
  /** Atomic packed integer operation when the target supplies complete lane semantics. */
  packed?: import("./Packed.ts").IRPackedOperation;
  analysisHint?: import("../r2/RadareInterface.ts").AnalysisHint;
  variableAccess?: import("../r2/RadareInterface.ts").VariableAccess;
  /** The architecture's implicit counted latch; body updates are not its iterator. */
  hardwareLoopLatch?: boolean;
  delaySlots?: number;
  sourceResultNames?: readonly string[];
  esil?: string;
  disasm?: string;
  bytes?: string;
  displayOperands?: IROperand[];
  explicitCallArgRegisters?: string[];
  /** Values recovered directly from an instruction sequence at the call. */
  explicitCallArgs?: IRExpression[];
  operandSource?: "opex" | "text";
  opex?: DecodedOperandDetails;
  /** Decoder access sets supplement lifted effects, including implicit operands.
   * They describe the whole instruction, without order or a must-write guarantee. */
  registerReads?: readonly string[];
  registerWrites?: readonly string[];
  condCode?: string;
  opType?: string;
  ptr?: number;
  ptrsize?: number;
  refs?: InstructionReference[];
  callTarget?: string;
  callTargetAddr?: number;
  objcDispatch?:
    import("../semantics/Arm64ObjectiveC.ts").Arm64ObjectiveCDispatch;
  callSummary?: FunctionSummary;
  /** Caller allocation at this call, excluding outgoing argument storage. */
  privateFrame?: import("./Storage.ts").PrivateFrame;
  /** Separate synchronous Swift error result defined by this invocation. */
  swiftErrorResult?: { storage: string; type?: string };
  /** Absent for unconditional calls. A missing predicate is an UnknownValueExpression. */
  conditionalCall?: IRExpression;
  tailCall?: boolean;
  /** A verified thunk passes through all of its incoming parameter slots. */
  forwardsEntryArguments?: boolean;
  jump?: number;
  fail?: number;
  /** Address of the instruction whose statement includes this operation. */
  foldedInto?: Addr;
  /** Null means consumed by another statement. Undefined uses ordinary lifting. */
  sourceStatement?: AstNode | null;
  /** Null means an explicit void return, with no machine result to recover. */
  sourceReturn?: ExprNode | null;
  sourceCall?: CallExpr;
  sourceSwitch?: ExprNode;
  sourceThrow?: ExprNode;
  sourceCondition?: ExprNode;
  /** Use this predicate only when the corresponding store is also consumed. */
  expandedCondition?: { predicate: ExprNode; producer: Addr };
  /** Evaluation-stack operations have no native counter. Null means the
   * operation wrote no source local. An absent field leaves native IR in use. */
  stackLocalWrite?: { index: number; selfUpdate: boolean } | null;
  readonly id: string;
  // optional original mnemonic string from disassembly (lowercased)
  public mnemonic?: string;
  // ESIL tokens that could not be lifted; set when expr is incomplete
  public unlifted?: string[];
  // All top-level effect expressions in program order for multi-assignment
  // instructions (e.g. arm64 ldp/stp); when set, `expr` is the last entry.
  public exprs?: IRExpression[];
  // True when the instruction's ESIL wrote condition-flag registers
  // (flag-setting arithmetic like arm64 subs/adds behaves as a compare).
  public setsFlags?: boolean;
  public flagResult?: IRExpression;
  /** Materialized truth value sampled before a deferred branch's effects. */
  public branchPredicate?: IRRegister;
  /** The transfer owns its predicate. Do not recover it from an
   * unrelated preceding comparison or status register. */
  public explicitPredicate?: boolean;
  /** A callee value sampled before intervening architectural slot effects. */
  public sampledCallee?: IRExpression;
  /** Adapter-proven displacement from a saved link value to its continuation. */
  public returnAddressBias?: number;
  public returnAddressRegister?: string;
  /** Proven kernel ABI writes; absent means the transition remains fully opaque. */
  public syscallClobbers?: readonly string[];
  /** Per-call ABI candidate storage; argument registers do not imply arity. */
  public callStorage?: {
    registerVarargs?: FunctionConvention["registerVarargs"];
    argumentRegisters: readonly string[];
    receiverRegister?: string;
    errorRegister?: string;
    /** Ordered integer result words, separate from a forced scalar result. */
    returnRegisters?: readonly string[];
    returnRegister?: string;
    preservedRegisters?: readonly string[];
    /** An adjacent call result needs prototype evidence before implicit use. */
    requiresPrototypeForForwarding?: boolean;
  };
  /** Explicit instruction storage wins over the callee's named convention. */
  get preservedRegisters(): readonly string[] | undefined {
    return this.callStorage?.preservedRegisters ??
      this.callSummary?.preservedRegisters;
  }
  constructor(
    public addr: Addr,
    public endAddr: Addr,
    public opcode: IROpcode,
    public operands: IROperand[] = [],
    public expr?: IRExpression,
    public annotation?: string,
    mnemonic?: string,
  ) {
    this.id = `${addr.toString(16)}:${opcode}`;
    this.mnemonic = mnemonic;
  }
  isReturn(): boolean {
    return this.opcode === IROpcode.Ret;
  }
  isCall(): boolean {
    return this.opcode === IROpcode.Call;
  }
  preservesMemoryOnCall(): boolean {
    return this.isCall() && this.callSummary?.effects?.memory === "none" &&
      !this.unlifted?.length && !instructionHasStateBarrier(this);
  }
  /** A guarded call may not run. A source statement already accounts for its call. */
  canReplayCall(): boolean {
    return this.isCall() && !this.conditionalCall && !this.sourceStatement &&
      !this.callSummary?.doesNotReturn;
  }
  isJump(): boolean {
    return this.opcode === IROpcode.Jmp || this.opcode === IROpcode.CJmp;
  }
  /** A known predicate can still guard an otherwise unknown effect. */
  markUnimplemented(guard?: IRExpression): void {
    this.unlifted = ["<unmodeled-instruction>"];
    const effect = new UnimplementedExpression(
      `unmodeled instruction at 0x${
        this.addr.toString(16)
      }: ${this.disasm} (bytes: ${this.bytes ?? "unknown"})`,
      this.unlifted,
    );
    this.exprs = undefined;
    this.expr = guard
      ? new ConditionalEffectExpression(guard, [effect])
      : effect;
  }
  toString(): string {
    const ops = this.operands.map((o) => o.toString()).join(", ");
    const ex = this.expr ? ` ; ${this.expr.toString()}` : "";
    const cm = this.annotation ? ` ; ${this.annotation}` : "";
    const mn = this.mnemonic ? ` (${this.mnemonic})` : "";
    return `${this.addr.toString(16)}: ${this.opcode} ${ops}${mn}${ex}${cm}`
      .trim();
  }
}

/** A decoded target takes precedence over operands used by the condition.
 * Bare branches can carry a single literal target without jump metadata. */
export function branchTarget(inst: IRInstruction): Addr | undefined {
  if (Number.isFinite(inst.jump)) return inst.jump;
  if (inst.operands?.length !== 1) return;
  const operand = inst.operands[0];
  if (!(operand instanceof IRConstant)) return;
  const addr = Number(operand.value);
  if (Number.isSafeInteger(addr)) return addr;
}

// -----------------------------------------------------------------------------
//  BASIC BLOCKS & FUNCTION
// -----------------------------------------------------------------------------
export class IRBasicBlock {
  /** Direct transfers removed when all paths meet at the next block. */
  bypassedJumps?: IRInstruction[];
  instructions: IRInstruction[] = [];
  successors: Set<IRBasicBlock> = new Set();
  predecessors: Set<IRBasicBlock> = new Set();
  switchOp?: IRSwitchInfo;
  endAddr: Addr;
  constructor(public addr: Addr) {
    this.endAddr = addr;
  }
  addInstruction(inst: IRInstruction): void {
    this.instructions.push(inst);
    this.endAddr = inst.endAddr;
  }
  addSuccessor(bb: IRBasicBlock): void {
    // Self-edges are real CFG edges (single-block loops) and matter for
    // dataflow: without them a loop-carried value looks loop-invariant.
    this.successors.add(bb);
    bb.predecessors.add(this);
  }
  toString(): string {
    const body = this.instructions.map((i) => "    " + i.toString()).join("\n");
    return `Block(0x${this.addr.toString(16)}->0x${
      this.endAddr.toString(16)
    }):\n${body}`;
  }
}

export interface IRSwitchCaseInfo {
  addr: Addr;
  value: number;
  jump: Addr;
}

export interface IRSwitchInfo {
  /** Range check and verified table index. */
  checkedIndex?: CheckedSwitchIndex;
  addr: Addr;
  tableAddr?: Addr;
  tableElemSize?: number;
  tableCount?: number;
  tableBase?: Addr;
  minVal: number;
  maxVal: number;
  defaultAddr?: Addr;
  cases: IRSwitchCaseInfo[];
  confidence?: "high" | "medium" | "low";
  provenance?: string[];
}

export interface IRStackVariableStorage {
  kind: "stack";
  base: string;
  baseRole: "stack" | "frame";
  offset: number;
  width?: number;
}

export interface IRRegisterVariableStorage {
  kind: "register";
  register: string;
}

export interface IRUnknownVariableStorage {
  kind: "unknown";
}

export type IRVariableStorage =
  | IRStackVariableStorage
  | IRRegisterVariableStorage
  | IRUnknownVariableStorage;

export interface IRVariableFact {
  name: string;
  kind: "arg" | "local";
  type?: TypeInfo;
  storage: IRVariableStorage;
  source: "afvj";
  confidence: "high" | "medium" | "low";
}

/** Function-local exception region copied from r2's standard bin metadata. */
export interface IRExceptionHandler {
  index: number;
  from: Addr;
  to: Addr;
  handler: Addr;
  filter: Addr;
  kind?: "catch" | "cleanup" | "filter";
  typeFilter?: number;
  type?: string;
  catchAll?: boolean;
}

export class IRFunction {
  attributes = NO_FUNCTION_ATTRIBUTES;
  summary?: FunctionSummary;
  callingConvention?: FunctionConvention & { name: string };
  receiver?: { name: string; storage: string; owner: string };
  /** Multiple class slots or symbol aliases prevent selecting a Swift method. */
  sharedSwiftMethod?: boolean;
  /** Source-level throwing declaration, optionally restricted to a nominal type. */
  swiftThrows?: true | string;
  /** Partial functions resume a saved context with a new register frame. */
  swiftResume?: "await" | "suspend";
  sourceRegisters?: ReadonlyMap<number, ReadonlyMap<string, ExprNode>>;
  goSignature?: GoSignature;
  goBuiltin?: import("../semantics/GoBuiltins.ts").GoBuiltin;
  /** Evidence about analysis boundaries or lifting that should reach the reader. */
  samples?: import("../analysis/ExternalFacts.ts").Observation[];
  factNotes: string[] = [];
  discardedResult = false;
  diagnostics: string[] = [];
  basicBlocks: Map<Addr, IRBasicBlock> = new Map();
  entryBlock!: IRBasicBlock;
  exitBlocks: Set<IRBasicBlock> = new Set();
  locals: Array<{
    name: string;
    type: TypeInfo;
    addr?: Addr;
    ref?: VariableReference;
    /** An explicit lifter temporary, not a recovered machine stack slot. */
    synthetic?: boolean;
    /** A source value captured by a language ABI adapter. */
    sourceValue?: boolean;
  }> = [];
  args: Array<{ name: string; type: TypeInfo; ref?: VariableReference }> = [];
  /** ABI register carrying the first/scalar return value, when known. */
  returnRegister?: string;
  /** JavaScript VM whose source-level semantics this function uses. */
  javascriptVm?: string;
  /**
   * Register-machine VMs (Dalvik) give every frame private registers: a call
   * writes only its result register. Native ABIs clobber caller-saved
   * registers, which is the default assumption.
   */
  callsPreserveRegisters?: boolean;
  /** An external machine observes register writes, including on exit. */
  observableRegisters?: boolean;
  /** Source-level JavaScript function modifiers supplied by bin metadata. */
  isAsync?: boolean;
  isGenerator?: boolean;
  /** Protected ranges and their handler entries. */
  exceptionHandlers: IRExceptionHandler[] = [];
  localVarFacts: IRVariableFact[] = [];
  constructor(
    public name: string,
    public addr: Addr,
    public returnType?: TypeInfo,
  ) {}
  createBlock(addr: Addr): IRBasicBlock {
    let bb = this.basicBlocks.get(addr);
    if (!bb) {
      bb = new IRBasicBlock(addr);
      this.basicBlocks.set(addr, bb);
      if (!this.entryBlock || addr === this.addr) this.entryBlock = bb;
    }
    return bb;
  }
  addInstruction(inst: IRInstruction, blockAddr: Addr): void {
    const bb = this.createBlock(blockAddr);
    bb.addInstruction(inst);
    if (inst.isReturn()) this.exitBlocks.add(bb);
  }
  addEdge(from: Addr, to: Addr): void {
    const f = this.createBlock(from);
    const t = this.createBlock(to);
    f.addSuccessor(t);
  }
  toString(): string {
    const hdr = `Function ${this.name} @ 0x${this.addr.toString(16)}`;
    const bbs = Array.from(this.basicBlocks.values())
      .sort((a, b) => a.addr - b.addr)
      .map((b) => b.toString()).join("\n\n");
    return `${hdr}\n${bbs}`;
  }
}

// -----------------------------------------------------------------------------
//  VISITOR & WALKER
// -----------------------------------------------------------------------------
export interface IRVisitor {
  visitFunction?(fn: IRFunction): void;
  visitBlock?(bb: IRBasicBlock): void;
  visitInstruction?(inst: IRInstruction): void;
  visitExpression?(expr: IRExpression): void;
}
/** All effect expressions of an instruction, in program order. */
export function instructionExprs(inst: IRInstruction): IRExpression[] {
  if (inst.exprs && inst.exprs.length > 0) return inst.exprs;
  return inst.expr ? [inst.expr] : [];
}

/** Device and opaque operations must stay visible. A normal load can be
 * mapped in place but cannot be replayed without checking intervening stores. */
export function isPlainValue(
  expr: IRExpression | IROperand,
  allowLoad = true,
): boolean {
  if (
    expr instanceof NullishExpression || expr instanceof ConstantExpression ||
    expr instanceof RegisterExpression ||
    expr instanceof IRConstant || expr instanceof IRRegister
  ) return true;
  const memory = memoryReference(expr);
  if (memory) return allowLoad && !memory.hardwareRegister;
  if (expr instanceof UnaryOpExpression) {
    return isPlainValue(expr.operand, allowLoad);
  }
  if (expr instanceof BinaryOpExpression) {
    return isPlainValue(expr.left, allowLoad) &&
      isPlainValue(expr.right, allowLoad);
  }
  if (expr instanceof ConditionalExpression) {
    return isPlainValue(expr.condition, allowLoad) &&
      isPlainValue(expr.whenTrue, allowLoad) &&
      isPlainValue(expr.whenFalse, allowLoad);
  }
  return expr instanceof ConversionExpression &&
    isPlainValue(expr.value, allowLoad) &&
    (!expr.size || isPlainValue(expr.size, allowLoad));
}

/** Operand-only IR assignments put the destination first. A decoded store
 * can put it on either side, but must have a single unambiguous source. */
export function storeFromOperands(
  inst: IRInstruction,
): AssignExpression | undefined {
  if (inst.expr || inst.exprs?.length || inst.operands.length !== 2) return;
  let [dst, src] = inst.operands;
  if (inst.opType === "store") {
    if (src instanceof IRMemoryRef) [dst, src] = [src, dst];
  } else if (inst.opcode !== IROpcode.Assign || inst.opType) return;
  if (!(dst instanceof IRMemoryRef)) return;
  const value = src instanceof IRRegister
    ? new RegisterExpression(src)
    : src instanceof IRConstant
    ? new ConstantExpression(src)
    : undefined;
  if (value) return new AssignExpression(new MemoryExpression(dst), value);
}

/** Bare IR copies write the whole operand. Decoded stores can truncate it. */
export function storeReference(
  inst: IRInstruction,
  effect: AssignExpression,
): IRMemoryRef | undefined {
  const ref = memoryReference(effect.dst);
  if (
    !ref || ref.size !== undefined || inst.opType ||
    inst.opcode !== IROpcode.Assign
  ) return ref;
  const src = effect.src;
  const size = src instanceof RegisterExpression
    ? src.register.size
    : src instanceof ConstantExpression
    ? src.constant.size
    : undefined;
  if (!size) return ref;
  return Object.assign(new IRMemoryRef(), ref, {
    size,
    sizeUnit: "bits" as const,
  });
}

/** A device read is an observable operation even if its value is unused. */
export function expressionHasHardwareRead(expr: IRExpression): boolean {
  return someIRExpression(
    expr,
    (node, destination) =>
      !destination && !!memoryReference(node)?.hardwareRegister,
  );
}

/** True when an expression contains semantics that were not lifted. */
export function expressionHasUnknownEffect(expr: IRExpression): boolean {
  return someIRExpression(
    expr,
    (node) => node instanceof UnknownEffectExpression,
  );
}

/** True when an instruction must be treated as an opaque state barrier. */
export function instructionHasUnknownEffect(inst: IRInstruction): boolean {
  return instructionExprs(inst).some(expressionHasUnknownEffect);
}

/** Known system operations and unknown effects both constrain state propagation. */
export function expressionHasStateBarrier(expr: IRExpression): boolean {
  return someIRExpression(
    expr,
    (node) =>
      node instanceof SystemEffectExpression ||
      node instanceof UnknownEffectExpression,
  );
}

export function instructionHasStateBarrier(inst: IRInstruction): boolean {
  return !!inst.lockedRmw ||
    instructionExprs(inst).some(expressionHasStateBarrier);
}

export function walkIR(fn: IRFunction, visitor: IRVisitor): void {
  visitor.visitFunction?.(fn);
  for (const bb of fn.basicBlocks.values()) {
    visitor.visitBlock?.(bb);
    for (const inst of bb.instructions) {
      visitor.visitInstruction?.(inst);
      for (const e of instructionExprs(inst)) walkIRExpression(e, visitor);
    }
  }
}

/** Lifter storage must participate in liveness and declaration recovery. */
export function temporaryRegisters(fn: IRFunction): Map<string, number> {
  const registers = new Map<string, number>();
  walkIR(fn, {
    visitExpression: (expression) => {
      if (
        expression instanceof RegisterExpression &&
        expression.register.temporary
      ) registers.set(expression.register.name, expression.register.size);
    },
  });
  return registers;
}

export function walkIRExpression(expr: IRExpression, v: IRVisitor): void {
  someIRExpression(expr, (node) => {
    v.visitExpression?.(node);
    return false;
  });
}

export function someExpressionRegisterWrite(
  expr: IRExpression,
  test: (name: string) => boolean,
): boolean {
  return someIRExpression(expr, (node) => {
    if (node instanceof SystemEffectExpression && node.output) {
      return test(node.output.name);
    }
    if (!(node instanceof AssignExpression)) return false;
    const dst = node.dst instanceof RegisterExpression
      ? node.dst.register
      : node.dst;
    return dst instanceof IRRegister && test(dst.name);
  });
}

/** Possible writes invalidate replay even if only one guarded arm writes.
 * A possible write alone cannot kill an incoming value for liveness. */
export function someRegisterWrite(
  inst: IRInstruction,
  test: (name: string) => boolean,
  start = 0,
): boolean {
  const effects = instructionExprs(inst);
  for (let i = start; i < effects.length; i++) {
    if (someExpressionRegisterWrite(effects[i], test)) return true;
  }
  if (!start && inst.registerWrites?.some(test)) return true;
  const dst = !start && operandRegisterWrite(inst);
  return !!dst && test(dst.name);
}

/** Comparisons and control operands read their first register. */
export function operandRegisterWrite(
  inst: IRInstruction,
): IRRegister | undefined {
  const dst = inst.operands[0];
  if (
    !(dst instanceof IRRegister) || inst.opcode === IROpcode.Cmp ||
    inst.opcode === IROpcode.Nop ||
    inst.isJump() || inst.isCall() || inst.isReturn()
  ) return;
  if (inst.opcode === IROpcode.Cmov || (!inst.expr && !inst.exprs?.length)) {
    return dst;
  }
}

/** Register destinations are writes. A store still reads its address. */
export function someRegisterRead(
  expr: IRExpression,
  test: (reg: IRRegister) => boolean,
  independent?: (node: IRExpression) => boolean,
): boolean {
  return someIRExpression(expr, (node, destination) => {
    if (independent?.(node)) return "skip";
    if (node instanceof RegisterExpression) {
      return !destination && test(node.register);
    }
    const ref =
      node instanceof AssignExpression && node.dst instanceof IRMemoryRef
        ? node.dst
        : memoryReference(node);
    return !!ref &&
      (!!ref.base && test(ref.base) || !!ref.index && test(ref.index));
  });
}

// A decoder reports physical reads even when both inputs cancel. Trust
// a lifted zero only for equal, unmodified register operands of XOR or
// subtraction. Other decoded inputs (e.g. a predicate) remain live.
function cancelledInput(inst: IRInstruction) {
  if (
    inst.opcode !== IROpcode.Xor && inst.opcode !== IROpcode.Sub &&
    inst.opType !== "xor" && inst.opType !== "sub"
  ) return;
  if (
    !(inst.expr instanceof AssignExpression) ||
    !(inst.expr.dst instanceof RegisterExpression) ||
    !(inst.expr.src instanceof ConstantExpression) ||
    Number(inst.expr.src.constant.value) !== 0 ||
    instructionExprs(inst).length !== 1 ||
    inst.opex?.operands?.some((o) =>
      o.shift || "ext" in o || o.vector_index !== undefined
    )
  ) return;
  const left = inst.operands.at(-2), right = inst.operands.at(-1);
  if (
    left instanceof IRRegister && right instanceof IRRegister &&
    left.name === right.name && left.size === right.size
  ) return left.name;
}

/** Inputs shared by loop recovery and dead code elimination. */
export function collectRegisterReads(
  inst: IRInstruction,
  reads: Set<string>,
): void {
  const add = (reg: IRRegister) => {
    reads.add(reg.name);
    return false;
  };
  if (inst.registerReads?.length) {
    const independent = cancelledInput(inst);
    for (const name of inst.registerReads) {
      if (name !== independent) reads.add(name);
    }
  }
  for (const effect of instructionExprs(inst)) someRegisterRead(effect, add);
  if (inst.conditionalCall) someRegisterRead(inst.conditionalCall, add);
  if (inst.flagResult) someRegisterRead(inst.flagResult, add);
  if (inst.sampledCallee) someRegisterRead(inst.sampledCallee, add);
}

/** Preorder search. Return the match directly through the recursion so
 * callers need neither a mutable visitor flag nor a second tree walk.
 * Return "skip" to ignore this subtree and continue with its siblings. */
export function someIRExpression(
  expr: IRExpression,
  test: (value: IRExpression, destination?: boolean) => boolean | "skip",
  destination = false,
): boolean {
  const match = test(expr, destination);
  if (match) return match === true;
  if (expr instanceof UnaryOpExpression) {
    return someIRExpression(expr.operand, test);
  }
  if (expr instanceof BinaryOpExpression) {
    return someIRExpression(expr.left, test) ||
      someIRExpression(expr.right, test);
  }
  if (expr instanceof AssignExpression) {
    return expr.dst instanceof IRExpression &&
        someIRExpression(expr.dst, test, true) ||
      someIRExpression(expr.src, test);
  }
  if (expr instanceof ConditionalExpression) {
    return someIRExpression(expr.condition, test) ||
      someIRExpression(expr.whenTrue, test) ||
      someIRExpression(expr.whenFalse, test);
  }
  if (expr instanceof ConditionalEffectExpression) {
    if (someIRExpression(expr.condition, test)) return true;
    for (const effect of expr.whenTrue) {
      if (someIRExpression(effect, test)) return true;
    }
    for (const effect of expr.whenFalse) {
      if (someIRExpression(effect, test)) return true;
    }
  } else if (expr instanceof ConversionExpression) {
    return someIRExpression(expr.value, test) ||
      !!expr.size && someIRExpression(expr.size, test);
  } else if (
    expr instanceof OpaqueValueExpression ||
    expr instanceof SystemEffectExpression
  ) {
    for (const op of expr.operands) if (someIRExpression(op, test)) return true;
  }
  return false;
}

// -----------------------------------------------------------------------------
//  SERIALIZATION HELPERS
// -----------------------------------------------------------------------------
export namespace IRSerializer {
  /** Serialize an IRFunction to JSON for caching. */
  export function serialize(fn: IRFunction): string {
    return JSON.stringify(fn, (_key, val) => {
      if (val instanceof Map) return { __map: Array.from(val.entries()) };
      if (val instanceof Set) return { __set: Array.from(val) };
      return val;
    });
  }
  /** Deserialize JSON back into an IRFunction instance. */
  export function deserialize(json: string): IRFunction {
    type PlainFn = Pick<IRFunction, "name" | "addr" | "returnType">;
    const plain: PlainFn = JSON.parse(json, (_k, v) => {
      if (v && v.__map) return new Map(v.__map);
      if (v && v.__set) return new Set(v.__set);
      return v;
    });
    const fn = new IRFunction(plain.name, plain.addr, plain.returnType);
    // Reconstruct blocks and instructions...
    // (omitted for brevity; implement as needed)
    return fn;
  }
}

// -----------------------------------------------------------------------------
//  END OF IR.ts
// -----------------------------------------------------------------------------
