// src/ir/IR.ts
// -----------------------------------------------------------------------------

import {
  type AddressSemantics,
  type IntegerSemantics,
  integerSemantics,
} from "./IntegerSemantics.ts";
import type { AstNode, ExprNode } from "../ast/HighLevelAST.ts";
import type { GoSignature } from "../semantics/GoMetadata.ts";
import { NO_FUNCTION_ATTRIBUTES } from "../analysis/FunctionAttributes.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type { FunctionConvention } from "../r2/RadareInterface.ts";
//  INTERMEDIATE REPRESENTATION (IR) LAYER
// -----------------------------------------------------------------------------
//  Defines the core IR data structures: operands, expressions, instructions,
//  basic blocks, functions, and utilities (pretty-printing, visitor, (de)serialization).
// -----------------------------------------------------------------------------

/** Address type (in bytes) */
export type Addr = number;
/** Bit-size type (8,16,32,64, etc.) */
export type BitSize = number;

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
  Cmov = "cmov",
  Invalid = "invalid",
}

// -----------------------------------------------------------------------------
//  TYPE INFORMATION
// -----------------------------------------------------------------------------
/** Rich type metadata for variables, expressions, and operands */
export class TypeInfo {
  constructor(
    public name: string,
    public size: BitSize,
    public isPointer = false,
    public isArray = false,
    public arraySize?: number,
    public underlyingType?: TypeInfo,
  ) {}

  /** Create a pointer type pointing to `to` */
  static pointer(to: TypeInfo): TypeInfo {
    return new TypeInfo(to.name + "*", to.size, true, false, undefined, to);
  }

  /** Create an integer type (signed/unsigned) */
  static integer(bits: BitSize, signed = true): TypeInfo {
    return new TypeInfo((signed ? "int" : "uint") + bits + "_t", bits);
  }

  static float(bits: 32 | 64): TypeInfo {
    return new TypeInfo(bits === 32 ? "float" : "double", bits);
  }

  /** The boolean result type of a comparison or logical operator. */
  static boolean(): TypeInfo {
    return new TypeInfo("bool", 8);
  }

  toString(): string {
    if (this.isArray) {
      return `${this.underlyingType?.toString() || this.name}[${
        this.arraySize ?? ""
      }]`;
    }
    return this.name;
  }
}

// -----------------------------------------------------------------------------
//  OPERANDS
// -----------------------------------------------------------------------------
/** Operand base interface */
export interface IROperand {
  readonly typeInfo?: TypeInfo;
  toString(): string;
}

/** Register operand */
export class IRRegister implements IROperand {
  /** Lifter-owned value storage, independent of the machine register bank. */
  temporary?: boolean;
  /**
   * This read sees the register's value from function entry: no definition
   * reaches it on any path. Reaching-definitions sets it when freezing a
   * value so that a later overwrite of the register cannot change what the
   * frozen read meant (`x0 = x1 + N; x1 = x8 + N` keeps x0 on the OLD x1).
   */
  entry?: boolean;
  /**
   * Address of the instruction that froze this read while the register's
   * value was unknown (killed by a call or a merge). The read only means
   * "the register at that point": a consumer at a later address must check
   * the register was not rewritten in between before spelling it.
   */
  readAt?: number;
  constructor(
    public name: string,
    public size: BitSize,
    public typeInfo?: TypeInfo,
  ) {}
  toString(): string {
    return this.name;
  }
}

/** Constant operand */
export class IRConstant implements IROperand {
  public integerFormat?: import("./IntegerFormat.ts").IntegerFormat;
  constructor(
    public value: number | bigint,
    public size: BitSize,
    public typeInfo?: TypeInfo,
  ) {}
  // Optional resolved string metadata (when constant represents an address to data)
  public resolvedString?: string;
  toString(): string {
    if (this.resolvedString) return `"${this.resolvedString}"`;
    return typeof this.value === "bigint"
      ? `0x${this.value.toString(16)}`
      : this.value.toString();
  }
}

/** Memory reference operand (base + index*scale + offset) */
export type MemorySizeUnit = "bits" | "bytes";

export class IRMemoryRef implements IROperand {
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
  ) {}
  toString(): string {
    const parts: string[] = [];
    if (this.base) parts.push(this.base.toString());
    if (this.index) parts.push(`${this.index.toString()}*${this.scale}`);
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

/** Memory load expression */
export class MemoryExpression extends IRExpression {
  constructor(public memref: IRMemoryRef) {
    super();
    const bits = memref.size === undefined
      ? undefined
      : memref.size * (memref.sizeUnit === "bytes" ? 8 : 1);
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
    const d = (this.dst as any).toString();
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
    public architecture: "v850" | "stm8" | "control",
    public operation:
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
  ) {
    super();
  }

  get intrinsic(): string {
    return `__reflow_${this.architecture}_${this.operation.replace(/-/g, "_")}`;
  }

  get terminates(): boolean {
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

/**
 * A value whose producer is known at the source level but has no useful
 * machine semantics: a Dalvik `new-instance`, `const-string` or `instance-of`
 * writes a reference or a truth value that ESIL can only approximate with a
 * table index. The tag and descriptor describe the source-level fact; the
 * operands are the machine inputs so dataflow keeps them live. Constant
 * propagation must never fold through this node.
 */
export class OpaqueValueExpression extends IRExpression {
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
  /** The architecture's implicit counted latch; body updates are not its iterator. */
  hardwareLoopLatch?: boolean;
  sourceResultNames?: readonly string[];
  callTarget?: string;
  callTargetAddr?: number;
  callSummary?: FunctionSummary;
  conditionalCall?: boolean;
  tailCall?: boolean;
  /** A verified thunk passes through all of its incoming parameter slots. */
  forwardsEntryArguments?: boolean;
  jump?: number;
  fail?: number;
  sourceStatement?: AstNode;
  sourceReturn?: ExprNode;
  sourceCondition?: ExprNode;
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
  /** A callee value sampled before intervening architectural slot effects. */
  public sampledCallee?: IRExpression;
  /** Adapter-proven displacement from a saved link value to its continuation. */
  public returnAddressBias?: number;
  public returnAddressRegister?: string;
  /** Per-call ABI candidate storage; argument registers do not imply arity. */
  /** Proven kernel ABI writes; absent means the transition remains fully opaque. */
  public syscallClobbers?: readonly string[];
  public callStorage?: {
    argumentRegisters: readonly string[];
    returnRegister?: string;
    preservedRegisters?: readonly string[];
  };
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
  isJump(): boolean {
    return this.opcode === IROpcode.Jmp || this.opcode === IROpcode.CJmp;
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

// -----------------------------------------------------------------------------
//  BASIC BLOCKS & FUNCTION
// -----------------------------------------------------------------------------
export class IRBasicBlock {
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
  addr: Addr;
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
  sourceRegisters?: ReadonlyMap<number, ReadonlyMap<string, ExprNode>>;
  goSignature?: GoSignature;
  /** Evidence about analysis boundaries or lifting that should reach the reader. */
  diagnostics: string[] = [];
  basicBlocks: Map<Addr, IRBasicBlock> = new Map();
  entryBlock!: IRBasicBlock;
  exitBlocks: Set<IRBasicBlock> = new Set();
  locals: Array<{
    name: string;
    type: TypeInfo;
    addr?: Addr;
    /** An explicit lifter temporary, not a recovered machine stack slot. */
    synthetic?: boolean;
    /** A source value captured by a language ABI adapter. */
    sourceValue?: boolean;
  }> = [];
  args: Array<{ name: string; type: TypeInfo; ref?: string }> = [];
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

/** A device read is an observable operation even if its value is unused. */
export function expressionHasHardwareRead(expr: IRExpression): boolean {
  if (expr instanceof MemoryExpression) return !!expr.memref.hardwareRegister;
  if (expr instanceof BinaryOpExpression) {
    return expressionHasHardwareRead(expr.left) ||
      expressionHasHardwareRead(expr.right);
  }
  if (expr instanceof UnaryOpExpression) {
    return expressionHasHardwareRead(expr.operand);
  }
  if (expr instanceof AssignExpression) {
    return expressionHasHardwareRead(expr.src);
  }
  if (expr instanceof ConversionExpression) {
    return expressionHasHardwareRead(expr.value);
  }
  if (expr instanceof ConditionalExpression) {
    return [expr.condition, expr.whenTrue, expr.whenFalse].some(
      expressionHasHardwareRead,
    );
  }
  if (expr instanceof ConditionalEffectExpression) {
    return [expr.condition, ...expr.whenTrue, ...expr.whenFalse].some(
      expressionHasHardwareRead,
    );
  }
  if (expr instanceof OpaqueValueExpression) {
    return expr.operands.some(expressionHasHardwareRead);
  }
  return false;
}

/** True when an expression contains semantics that were not lifted. */
export function expressionHasUnknownEffect(expr: IRExpression): boolean {
  if (expr instanceof UnknownEffectExpression) return true;
  if (expr instanceof ConditionalEffectExpression) {
    return [...expr.whenTrue, ...expr.whenFalse].some(
      expressionHasUnknownEffect,
    );
  }
  return false;
}

/** True when an instruction must be treated as an opaque state barrier. */
export function instructionHasUnknownEffect(inst: IRInstruction): boolean {
  return instructionExprs(inst).some(expressionHasUnknownEffect);
}

/** Known system operations and unknown effects both constrain state propagation. */
export function expressionHasStateBarrier(expr: IRExpression): boolean {
  return expr instanceof SystemEffectExpression ||
    expressionHasUnknownEffect(expr) ||
    expr instanceof ConditionalEffectExpression &&
      [...expr.whenTrue, ...expr.whenFalse].some(expressionHasStateBarrier);
}

export function instructionHasStateBarrier(inst: IRInstruction): boolean {
  return instructionExprs(inst).some(expressionHasStateBarrier);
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
  v.visitExpression?.(expr);
  if (expr instanceof UnaryOpExpression) {
    walkIRExpression(expr.operand, v);
  } else if (expr instanceof BinaryOpExpression) {
    walkIRExpression(expr.left, v);
    walkIRExpression(expr.right, v);
  } else if (expr instanceof AssignExpression) {
    // dst may be operand or expression
    if (expr.dst instanceof IRExpression) walkIRExpression(expr.dst, v);
    walkIRExpression(expr.src, v);
  } else if (expr instanceof ConditionalExpression) {
    walkIRExpression(expr.condition, v);
    walkIRExpression(expr.whenTrue, v);
    walkIRExpression(expr.whenFalse, v);
  } else if (expr instanceof ConditionalEffectExpression) {
    walkIRExpression(expr.condition, v);
    for (const effect of expr.whenTrue) walkIRExpression(effect, v);
    for (const effect of expr.whenFalse) walkIRExpression(effect, v);
  } else if (expr instanceof ConversionExpression) {
    walkIRExpression(expr.value, v);
    if (expr.size) walkIRExpression(expr.size, v);
  } else if (
    expr instanceof OpaqueValueExpression ||
    expr instanceof SystemEffectExpression
  ) {
    for (const operand of expr.operands) walkIRExpression(operand, v);
  } else if (expr instanceof MemoryExpression) {
    // nothing further
  } else if (
    expr instanceof ConstantExpression || expr instanceof RegisterExpression ||
    expr instanceof UnknownEffectExpression
  ) {
    // leaf nodes
  }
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
    interface PlainFn {
      name: string;
      addr: number;
      returnType?: any;
      basicBlocks: any;
      entryBlock: { addr: number };
    }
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
