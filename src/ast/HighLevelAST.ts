// src/ast/HighLevelAst.ts
// -----------------------------------------------------------------------------
//  HIGH-LEVEL ABSTRACT SYNTAX TREE (AST)
// -----------------------------------------------------------------------------
//  Represents structured, typed code constructs for output (C, Rust, etc.).
//  Nodes carry address ranges, type descriptors, and annotations for comments.
// -----------------------------------------------------------------------------

import { Addr, type NullishKind, TypeInfo } from "../ir/IR.ts";
import { NO_FUNCTION_ATTRIBUTES } from "../analysis/FunctionAttributes.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";
import type { FunctionConvention } from "../r2/RadareInterface.ts";
import type {
  AddressSemantics,
  IntegerSemantics,
} from "../ir/IntegerSemantics.ts";
import { BinaryOperator, FunctionType, UnaryOperator } from "../ir/IRTypes.ts";

// Inclusive-exclusive address range: [start, end)
export type AddrRange = [Addr, Addr];

export enum AstKind {
  Program,
  Function,
  Block,
  VariableDecl,
  Return,
  Break,
  Continue,
  Label,
  Goto,
  ExprStmt,
  Assignment,
  If,
  Loop,
  Switch,
  SwitchCase,
  // Expressions
  Const,
  VarRef,
  MemberAccess,
  ArrayAccess,
  Unary,
  Binary,
  Call,
  Cast,
  /** Memory dereference */
  Deref,
  /** Conditional ternary expression */
  Conditional,
  /** Enum constant */
  EnumConst,
  /** JavaScript/C++-style exception statement; appended to preserve kind values. */
  Throw,
  /** Structured protected region; appended to preserve existing kind values. */
  Try,
  Tuple,
  Composite,
  AbiProjection,
  TupleAssignment,
  Nullish,
}
/** Visitor pattern for AST traversal */
export interface AstVisitor<Result = unknown> {
  visitProgram?(n: ProgramNode): Result;
  visitFunction?(n: FunctionNode): Result;
  visitBlock?(n: BlockNode): Result;
  visitVariableDecl?(n: VariableDeclNode): Result;
  visitReturn?(n: ReturnNode): Result;
  visitThrow?(n: ThrowNode): Result;
  visitTry?(n: TryNode): Result;
  visitBreak?(n: BreakNode): Result;
  visitContinue?(n: ContinueNode): Result;
  visitLabel?(n: LabelNode): Result;
  visitGoto?(n: GotoNode): Result;
  visitExprStmt?(n: ExprStmtNode): Result;
  visitAssignment?(n: AssignmentNode): Result;
  visitIf?(n: IfNode): Result;
  visitLoop?(n: LoopNode): Result;
  visitSwitch?(n: SwitchNode): Result;
  visitSwitchCase?(n: SwitchCase): Result;
  visitConst?(n: ConstExpr): Result;
  visitNullish?(n: NullishExpr): Result;
  visitVarRef?(n: VarRefExpr): Result;
  visitMemberAccess?(n: MemberAccessExpr): Result;
  visitArrayAccess?(n: ArrayAccessExpr): Result;
  visitUnary?(n: UnaryExpr): Result;
  visitBinary?(n: BinaryExpr): Result;
  visitCall?(n: CallExpr): Result;
  visitCast?(n: CastExpr): Result;
  /** Visit memory dereference */
  visitMem?(n: MemExpr): Result;
  visitConditional?(n: ConditionalExpr): Result;
  visitEnumConst?(n: EnumConstExpr): Result;
  visitTuple?(n: TupleExpr): Result;
  visitComposite?(n: CompositeExpr): Result;
  visitAbiProjection?(n: AbiProjectionExpr): Result;
  visitTupleAssignment?(n: TupleAssignmentNode): Result;
}

/** Base AST node */
export abstract class AstNode {
  /** JVM spelling before conversion to the inferred machine type. */
  declare javaType?: string;
  abstract readonly kind: AstKind;
  constructor(
    public addrRange: AddrRange,
    public typeInfo?: TypeInfo,
    public annotation?: string,
  ) {}
  abstract toString(indent?: number): string;
  accept<Result>(visitor: AstVisitor<Result>): Result | undefined {
    const name = this.kind === AstKind.Deref ? "Mem" : AstKind[this.kind];
    const visit = visitor[`visit${name}` as keyof AstVisitor] as
      | ((node: AstNode) => Result)
      | undefined;
    return visit?.call(visitor, this);
  }
}

// -----------------------------------------------------------------------------
//  PROGRAM & FUNCTION NODES
// -----------------------------------------------------------------------------
export class ProgramNode extends AstNode {
  readonly kind = AstKind.Program;
  constructor(
    addrRange: AddrRange,
    public functions: FunctionNode[] = [],
    public globals: VariableDeclNode[] = [],
  ) {
    super(addrRange);
  }
  toString(): string {
    return this.functions.map((f) => f.toString()).join("\n\n");
  }
}

export class FunctionNode extends AstNode {
  factNotes?: string[];
  diagnostics?: string[];
  attributes = NO_FUNCTION_ATTRIBUTES;
  /** This body preserves explicit machine-frame operations. */
  hasCustomFrame = false;
  summary?: FunctionSummary;
  callingConvention?: FunctionConvention & { name: string };
  receiver?: { name: string; storage: string; owner: string };
  readonly kind = AstKind.Function;
  /** Callee body ranges retained by call expansion, for source locations. */
  inlineOrigins?: AddrRange[];
  /** Distinct source symbols that share this entry point. */
  symbolAliases?: readonly string[];
  /** Swift conformances sharing a stripped implementation. */
  swiftWitnesses?: readonly string[];
  /** Fixed Swift class metadata slots sharing this entry. */
  swiftVTableSlots?: readonly string[];
  /** Rust source access and machine linkage are independent. */
  rust?: {
    access?: "public" | "private" | "protected";
    external?: boolean;
    nocall?: boolean;
  };
  /** A verified Swift property getter with its indirect result lifted. */
  swiftProperty?: string;
  /** Enum type constructed by a recovered init?(rawValue:). */
  swiftFailableInitializer?: string;
  /** Class whose verified parameterless initializer delegates to super. */
  swiftSuperInitializer?: string;
  /** Selector omitted from the source parameter list of an @objc bridge. */
  objcBridgeSelector?: string;
  /** Source-level async modifier on a function entry. */
  isAsync = false;
  isGenerator = false;
  constructor(
    addrRange: AddrRange,
    public name: string,
    public signature: FunctionType,
    public body: BlockNode,
    annotation?: string,
  ) {
    super(addrRange, undefined, annotation);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const params = this.signature.parameters
      .map((p) => p.type.name + " " + p.name).join(", ");
    const hdr =
      `${pad}${this.signature.returnType.name} ${this.name}(${params})`;
    return hdr + " " + this.body.toString(indent);
  }
}

// -----------------------------------------------------------------------------
//  BLOCK & STATEMENTS
// -----------------------------------------------------------------------------
export class BlockNode extends AstNode {
  readonly kind = AstKind.Block;
  /** A named lexical scope that can be exited with a matching break. */
  declare breakLabel?: string;
  constructor(
    addrRange: AddrRange,
    public statements: AstNode[] = [],
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const inner = this.statements
      .map((s) => s.toString(indent + 2)).join("\n");
    return `${pad}{\n${inner}\n${pad}}`;
  }
}

export class VariableDeclNode extends AstNode {
  readonly kind = AstKind.VariableDecl;
  declare typeInfo: TypeInfo;
  declare weakType?: boolean;
  /** Source binding is initialized once, possibly in disjoint branches. */
  declare immutable?: boolean;
  constructor(
    addrRange: AddrRange,
    public name: string,
    typeInfo: TypeInfo,
    public initializer?: AstNode,
    annotation?: string,
  ) {
    super(addrRange, typeInfo, annotation);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const init = this.initializer ? " = " + this.initializer.toString() : "";
    return `${pad}${this.typeInfo.name} ${this.name}${init};`;
  }
}

export class ReturnNode extends AstNode {
  readonly kind = AstKind.Return;
  // Missing result evidence is distinct from a void return and from an
  // explicit zero. Use the same opaque value as an unresolved IR operand.
  markUnknownValue(reason = "undefined return value"): void {
    this.expr = CallExpr.unknownValue(this.addrRange, reason);
    this.annotation = reason;
    this.synthetic = true;
    this.confidence = "low";
    this.provenance = ["unknown-return-value"];
  }

  declare flowUnreachable?: boolean;
  /** A proven numeric zero is a null candidate only in native pointer contexts. */
  declare flowZero?: boolean;
  declare flowNull?: boolean;
  declare synthetic?: boolean;
  declare confidence?: "low";
  declare provenance?: string[];
  constructor(addrRange: AddrRange, public expr?: AstNode) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    return exprToString(this.expr, pad + "return");
  }
}

export abstract class ExprNode extends AstNode {
  integer?: IntegerSemantics;
  address?: AddressSemantics;
  abstract override readonly kind: AstKind;
}

/** Source values returned together; a tuple is not a machine integer. */
export class TupleExpr extends ExprNode {
  readonly kind = AstKind.Tuple;
  constructor(addrRange: AddrRange, public values: ExprNode[]) {
    super(addrRange);
  }
  toString(): string {
    return this.values.map((v) => v.toString()).join(", ");
  }
}

export class CompositeExpr extends ExprNode {
  readonly kind = AstKind.Composite;
  declare typeInfo: TypeInfo;
  constructor(
    addrRange: AddrRange,
    type: TypeInfo,
    public fields: Array<{ name?: string; value: ExprNode }>,
    public rawWords = false,
  ) {
    super(addrRange, type);
  }
  toString(): string {
    return `${this.typeInfo.name}{${
      this.fields.map((f) => (f.name ? f.name + ": " : "") + f.value.toString())
        .join(", ")
    }}`;
  }
}

/** A word of an aggregate ABI value, retained until its consumer can reassemble it. */
export class AbiProjectionExpr extends ExprNode {
  readonly kind = AstKind.AbiProjection;
  constructor(
    addrRange: AddrRange,
    public value: ExprNode,
    public word: number,
    public sourceType: string,
    type?: TypeInfo,
    public representation:
      | "string"
      | "slice"
      | "interface"
      | "box"
      | "optionalPayload"
      | "optional" = "interface",
  ) {
    super(addrRange, type);
  }
  static split(
    value: ExprNode,
    sourceType: string,
    shape: "optional" | "slice" | "string" | "interface",
    type?: TypeInfo,
  ) {
    const range = value.addrRange;
    const word = (i: number) =>
      new AbiProjectionExpr(range, value, i, sourceType, type, shape);
    return shape === "slice" ? [word(0), word(1), word(2)] : [word(0), word(1)];
  }

  /** Match selected words by source identity, even when two inputs print alike. */
  static source(
    words: readonly (ExprNode | null)[],
    shape: AbiProjectionExpr["representation"],
    sourceType?: string,
  ) {
    const first = words[0];
    if (
      !(first instanceof AbiProjectionExpr) || first.word !== 0 ||
      first.representation !== shape ||
      sourceType !== undefined && first.sourceType !== sourceType
    ) return;
    for (let i = 1; i < words.length; i++) {
      const part = words[i];
      if (part === null) continue;
      if (
        !(part instanceof AbiProjectionExpr) || part.word !== i ||
        part.representation !== shape ||
        part.sourceType !== first.sourceType || part.value !== first.value
      ) return;
    }
    return first.value;
  }
  toString(): string {
    return `abiword(${this.value.toString()}, ${this.word}, ${this.sourceType})`;
  }
}

/** Exactly one call produces all these source results. */
export class TupleAssignmentNode extends AstNode {
  readonly kind = AstKind.TupleAssignment;
  constructor(
    addrRange: AddrRange,
    public targets: ExprNode[],
    public value: ExprNode,
  ) {
    super(addrRange);
  }
  toString(): string {
    return `${
      this.targets.map((v) => v.toString()).join(", ")
    } = ${this.value.toString()}`;
  }
}

export class ThrowNode extends AstNode {
  readonly kind = AstKind.Throw;
  constructor(addrRange: AddrRange, public expr: AstNode) {
    super(addrRange);
  }
  toString(indent = 0): string {
    return `${" ".repeat(indent)}throw ${this.expr.toString()};`;
  }
}

export class BreakNode extends AstNode {
  readonly kind = AstKind.Break;
  /** A break can leave an enclosing loop or named scope. */
  loopLabel?: string;
  toString(i = 0): string {
    return " ".repeat(i) +
      (this.loopLabel ? "break " + this.loopLabel + ";" : "break;");
  }
}

export class ContinueNode extends AstNode {
  readonly kind = AstKind.Continue;
  toString(i = 0): string {
    return " ".repeat(i) + "continue;";
  }
}

export class LabelNode extends AstNode {
  readonly kind = AstKind.Label;
  constructor(addrRange: AddrRange, public name: string) {
    super(addrRange);
  }
  toString(i = 0): string {
    return " ".repeat(i) + `${this.name}:`;
  }
}

export class GotoNode extends AstNode {
  readonly kind = AstKind.Goto;
  constructor(
    addrRange: AddrRange,
    public target: number,
    public label: string = labelNameForAddr(target),
  ) {
    super(addrRange);
  }
  toString(i = 0): string {
    return " ".repeat(i) + `goto ${this.label};`;
  }
}

export class ExprStmtNode extends AstNode {
  readonly kind = AstKind.ExprStmt;
  constructor(addrRange: AddrRange, public expr: AstNode) {
    super(addrRange, expr.typeInfo);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    return `${pad}${this.expr.toString()};`;
  }
}

export class AssignmentNode extends AstNode {
  readonly kind = AstKind.Assignment;
  /** The target is a by-reference lvalue even if printed as a variable. */
  declare indirectStore?: boolean;
  constructor(
    addrRange: AddrRange,
    public target: AstNode,
    public value: AstNode,
  ) {
    super(addrRange, value.typeInfo);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    return `${pad}${this.target.toString()} = ${this.value.toString()};`;
  }
}

// -----------------------------------------------------------------------------
//  CONTROL FLOW: IF, LOOP, SWITCH
// -----------------------------------------------------------------------------
/** A field binds a name, ignores a value (_) or matches a case or tuple. */
export interface SwiftPatternField {
  label?: string;
  value: string | SwiftCasePattern | { tuple: SwiftPatternField[] };
}

export interface SwiftCasePattern {
  name: string;
  fields: SwiftPatternField[];
}

export class IfNode extends AstNode {
  /** For if case, condition holds the value being matched. */
  swiftPattern?: SwiftCasePattern;
  readonly kind = AstKind.If;
  constructor(
    addrRange: AddrRange,
    public condition: AstNode,
    public thenBlock: BlockNode,
    public elseBlock?: BlockNode,
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const cond = this.condition.toString();
    const thenStr = this.thenBlock.toString(indent);
    const elseStr = this.elseBlock
      ? " else " + this.elseBlock.toString(indent)
      : "";
    return `${pad}if (${cond}) ${thenStr}${elseStr}`;
  }
}

export enum LoopType {
  While,
  DoWhile,
  For,
  ForIn,
}
export class LoopNode extends AstNode {
  readonly kind = AstKind.Loop;
  loopLabel?: string;
  /** Source-language iteration target for ForIn loops. */
  public iterationVariable?: ExprNode;
  /** Source-language enumerable expression for ForIn loops. */
  public iterable?: ExprNode;
  constructor(
    addrRange: AddrRange,
    public loopType: LoopType,
    public init?: AstNode,
    public condition?: AstNode,
    public iter?: AstNode,
    public body: BlockNode = new BlockNode(addrRange),
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent) +
      (this.loopLabel ? this.loopLabel + ": " : "");
    switch (this.loopType) {
      case LoopType.While:
        return `${pad}while (${this.condition?.toString()}) ${
          this.body.toString(indent)
        }`;
      case LoopType.DoWhile:
        return `${pad}do ${
          this.body.toString(indent)
        } while (${this.condition?.toString()});`;
      case LoopType.For: {
        const initStr = this.init?.toString(0).replace(/;$/, "") || "";
        const condStr = this.condition?.toString() || "";
        const iterStr = this.iter?.toString(0).replace(/;$/, "") || "";
        return `${pad}for (${initStr}; ${condStr}; ${iterStr}) ${
          this.body.toString(indent)
        }`;
      }
      case LoopType.ForIn:
        return `${pad}for (${this.iterationVariable?.toString()} in ${this.iterable?.toString()}) ${
          this.body.toString(indent)
        }`;
      default:
        throw new Error("Invalid loop type");
    }
  }
}

export class SwitchCase extends AstNode {
  /** Original text, distinct from a case name or the default arm. */
  swiftString?: string;
  swiftPattern?: SwiftCasePattern;
  /** Evaluated after pattern binding. Failure tries the next case. */
  whereCondition?: ExprNode;
  /** Distinct labels may enter the same basic block. */
  entryAddr?: number;
  /** Ordinal tag of a named enum case, independent of its raw value. */
  tagValue?: number;
  /** Secondary discriminator for Swift cases sharing an empty tag. */
  emptyIndex?: number;
  readonly kind = AstKind.SwitchCase;
  constructor(
    addrRange: AddrRange,
    public label: number | string,
    public body: BlockNode,
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const lab = this.label === "default" ? "default" : `case ${this.label}`;
    return `${pad}${lab}: ${this.body.toString(indent)}`;
  }
}

export interface ObservedTarget {
  address: number;
  raw: string;
  source: string;
  name?: string;
  case?: number;
}
export class SwitchNode extends AstNode {
  observedTargets?: ObservedTarget[];
  /** All cases of a known enum are present. */
  exhaustive?: boolean;
  readonly kind = AstKind.Switch;
  constructor(
    addrRange: AddrRange,
    public expr: AstNode,
    public cases: SwitchCase[],
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    const exprStr = this.expr.toString();
    const casesStr = this.cases.map((c) => c.toString(indent + 2)).join("\n");
    return `${pad}switch (${exprStr}) {\n${casesStr}\n${pad}}`;
  }
}

export class TryNode extends AstNode {
  declare handlerAddr?: number;
  declare sharedPad?: boolean;
  readonly kind = AstKind.Try;
  constructor(
    addrRange: AddrRange,
    public tryBlock: BlockNode,
    public catchVariable?: string,
    public catchBlock?: BlockNode,
    public finallyBlock?: BlockNode,
    public catchClauses: Array<{
      kind?: "catch" | "cleanup" | "filter";
      type?: string;
      typeFilter?: number;
      catchAll?: boolean;
      /** Clause-specific handler body split out of a shared landing pad. */
      body?: BlockNode;
    }> = [],
  ) {
    super(addrRange);
  }
  toString(indent = 0): string {
    const pad = " ".repeat(indent);
    let result = `${pad}try ${this.tryBlock.toString(indent)}`;
    if (this.catchBlock) {
      result += ` catch (${this.catchVariable || "error"}) ${
        this.catchBlock.toString(indent)
      }`;
    }
    if (this.finallyBlock) {
      result += ` finally ${this.finallyBlock.toString(indent)}`;
    }
    return result;
  }
}

export function labelNameForAddr(addr: number): string {
  return `label_${addr.toString(16)}`;
}

// -----------------------------------------------------------------------------
//  EXPRESSIONS
// -----------------------------------------------------------------------------
/** Copy mutable nodes and records once per subtree, preserving internal
 * aliases. Ranges, type and machine facts and external handles are shared. */
export function cloneAst<T>(node: T): T {
  const copies = new Map<object, object>();
  function copy(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    const known = copies.get(value);
    if (known) return known;
    if (value instanceof Map || value instanceof Set) return value;
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      copies.set(value, items);
      for (const item of value) items.push(copy(item));
      return items;
    }
    const result: Record<string, unknown> = Object.create(
      Object.getPrototypeOf(value),
    );
    copies.set(value, result);
    for (const [key, item] of Object.entries(value)) {
      result[key] =
        key === "typeInfo" || key === "addrRange" || key === "toType" ||
          key === "integer" || key === "address"
          ? item
          : copy(item);
    }
    return result;
  }
  return copy(node) as T;
}

/** Neither a variable read nor a numeric constant. */
export class NullishExpr extends ExprNode {
  readonly kind = AstKind.Nullish;
  constructor(
    range: AddrRange,
    public readonly literalKind: NullishKind,
    type?: TypeInfo,
  ) {
    super(range, type ?? new TypeInfo(literalKind, 0));
  }
  toString(): string {
    return this.literalKind;
  }
}

/** Also accept the tagged zero used by older AST producers and scripts. */
export function nullishKind(
  node: AstNode | undefined,
): NullishKind | undefined {
  if (node instanceof NullishExpr) return node.literalKind;
  if (node instanceof ConstExpr && node.literalKind === "null") return "null";
}

export class ConstExpr extends ExprNode {
  readonly kind = AstKind.Const;
  asciiComment?: string;
  /** Candidate interpretation of the original bits, pending a typed use. */
  doubleValue?: number;
  get doubleLiteral(): string | undefined {
    const value = this.doubleValue;
    if (value === undefined) return;
    if (value === 0 && 1 / value < 0) return "-0.0";
    const text = String(value);
    return /[.e]/i.test(text) ? text : text + ".0";
  }
  public integerFormat?: import("../ir/IntegerFormat.ts").IntegerFormat;
  /** The source-level spelling differs from an ordinary C string literal. */
  public literalKind?: "cfstring" | "class" | "char" | "template" | "null";
  constructor(
    addrRange: AddrRange,
    public value: number | bigint | string,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    if (this.literalKind === "null") return "null";
    if (typeof this.value === "string") {
      try {
        return JSON.stringify(this.value);
      } catch (e) {
        return '"' + String(this.value).replace(/"/g, '"') + '"';
      }
    }
    return `${this.value}`;
  }
}

export class EnumConstExpr extends ExprNode {
  readonly kind = AstKind.EnumConst;
  constructor(
    addrRange: AddrRange,
    public name: string,
    public enumName?: string,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return this.enumName ? `${this.enumName}::${this.name}` : `${this.name}`;
  }
}

export class VarRefExpr extends ExprNode {
  /** Possible source values at this read, independent of the storage type. */
  declare flowKinds?: number;
  /** Original JVM descriptor for an instanceof test or a static field owner. */
  declare typeName?: string;
  declare staticOwner?: string;
  declare singleton?: boolean;
  declare isThis?: boolean;
  readonly kind = AstKind.VarRef;
  declare typeReference?: boolean;
  constructor(
    addrRange: AddrRange,
    public name: string,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return this.name;
  }
}

export class MemberAccessExpr extends ExprNode {
  declare staticField?: boolean;
  declare propertyAccess?: boolean;
  declare safeCall?: boolean;
  readonly kind = AstKind.MemberAccess;
  constructor(
    addrRange: AddrRange,
    public object: ExprNode,
    public member: string,
    typeInfo?: TypeInfo,
    /** Access through a pointer (`a->b`) rather than a value (`a.b`). */
    public arrow = false,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `${this.object.toString()}${this.arrow ? "->" : "."}${this.member}`;
  }
}

export class ArrayAccessExpr extends ExprNode {
  readonly kind = AstKind.ArrayAccess;
  constructor(
    addrRange: AddrRange,
    public array: ExprNode,
    public index: ExprNode,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `${this.array.toString()}[${this.index.toString()}]`;
  }
}

export class UnaryExpr extends ExprNode {
  readonly kind = AstKind.Unary;
  constructor(
    addrRange: AddrRange,
    public op: UnaryOperator,
    public operand: ExprNode,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `(${this.op}${this.operand.toString()})`;
  }
}

export class BinaryExpr extends ExprNode {
  floating?: boolean;
  /** FP input width of a comparison whose result itself is Boolean. */
  floatCompareBits?: 32 | 64;
  readonly kind = AstKind.Binary;
  /** Machine integer arithmetic with modular overflow. */
  wrapsInteger?: boolean;
  constructor(
    addrRange: AddrRange,
    public op: BinaryOperator,
    public left: ExprNode,
    public right: ExprNode,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `(${this.left.toString()} ${this.op} ${this.right.toString()})`;
  }
}

export class CallExpr extends ExprNode {
  /** Opaque input with an origin for diagnostics and structural output. */
  static unknownValue(
    range: AddrRange,
    reason: string,
    ...inputs: ExprNode[]
  ): CallExpr {
    const value = new CallExpr(range, "__reflow_unknown_value", [
      new ConstExpr(range, reason),
      new ConstExpr(range, range[0]),
      ...inputs,
    ]);
    value.callKind = "unknown-value";
    return value;
  }

  observedTargets?: ObservedTarget[];
  declare safeCall?: boolean;
  declare arrayLiteral?: boolean;
  declare compareType?: string;
  /** Resolved JVM constructor, including parameter descriptors. */
  declare constructed?:
    import("../semantics/JavaTypes.ts").JavaMethodDescriptor;
  /** Original CIL return or allocation type exposed to hooks. */
  declare csharpType?: string;
  /** Synchronous Swift error output bound at this call site. */
  swiftError?: { storage: string; mode: "try" | "try?" };
  /** Preserve runtime syntax when message metadata contradicts the ABI. */
  unresolvedObjectiveC?: boolean;
  functionSummary?: FunctionSummary;
  readonly kind = AstKind.Call;
  /** Caller-side ABI slots; they may differ from the function's inputs. */
  argumentStorage?: readonly string[];
  /** Source labels for recovered arguments, with "_" for positional arguments. */
  argumentLabels?: readonly string[];
  /** ABI register that receives this call's scalar result, when known. */
  returnStorage?: string;
  /** Parameter types supplied by a semantic adapter, independent of symbol names. */
  parameterTypes?: Array<TypeInfo | undefined>;
  /** Proven terminal operation, e.g. the kernel's exit syscall. */
  doesNotReturn?: boolean;
  /** Raw kernel metadata retained for visitors and custom renderers. */
  syscall?: {
    number?: number;
    /** A partial selector for display only. Never used for syscall lookup. */
    numberHint?: { value: number; bits: number };
    formats?: string;
    argumentNames?: readonly string[];
    errorRegister?: string;
    /** Original kernel entry and selector when a pointed-to vector is expanded. */
    multiplexer?: { name: string; selector: number };
  };
  /** Source instruction call flavour, e.g. `invoke-static` or `invoke-super`. */
  callKind?: string;
  /** Recorded destinations of an indirect branch left in the AST. */
  branchTargets?: number[];
  /** Explicit register effects for CPU intrinsics; these do not follow an ABI. */
  machineClobbers?: readonly string[] | "all";
  /** JVM descriptor allocated by a Dalvik `new-instance`/`new-array`. */
  allocationType?: string;
  /** Original metadata operand of a runtime handle. */
  declare metadataToken?: string;
  /** Expression invoked when the callee is not a static symbol name. */
  callee?: ExprNode;
  /** A raw machine address still needs a function pointer conversion. */
  untypedCallee?: boolean;
  /** Direct callee address retained from r2's CALL xref. */
  targetAddr?: number;
  /** Vtable dispatch recovered from the register load chain. */
  cPlusPlusVirtualCall?: {
    owner?: string;
    method: string;
    vtableOffset: number;
  };
  /** JavaScript receiver supplied through Function.prototype.call. */
  receiver?: ExprNode;
  /** Render this invocation as a source-language constructor call. */
  constructorCall?: boolean;
  constructor(
    addrRange: AddrRange,
    public func: string,
    public args: ExprNode[],
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    const as = this.args.map((a) => a.toString()).join(", ");
    return `${this.callee ? this.callee.toString() : this.func}(${as})`;
  }
}

export class CastExpr extends ExprNode {
  /** The conversion affects the C operation even when display casts are hidden. */
  declare requiredInC?: boolean;
  /** A failed source cast yields null. */
  declare safeCast?: boolean;
  /** Conversion introduced to preserve a machine register write. */
  registerTruncation = false;
  readonly kind = AstKind.Cast;
  constructor(
    addrRange: AddrRange,
    public toType: TypeInfo,
    public expr: ExprNode,
  ) {
    super(addrRange, toType);
  }
  toString(): string {
    return `(${this.toType.name})${this.expr.toString()}`;
  }
}
/** Memory dereference expression (`*expr`) */
export class MemExpr extends ExprNode {
  readonly kind = AstKind.Deref;
  /** Exact name of the storage at this address. */
  symbol?: string;
  hardwareRegister?: import("../semantics/Hardware.ts").HardwareRegister;
  constructor(
    addrRange: AddrRange,
    public expr: ExprNode,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `*${this.expr.toString()}`;
  }
}

export class ConditionalExpr extends ExprNode {
  readonly kind = AstKind.Conditional;
  constructor(
    addrRange: AddrRange,
    public condition: ExprNode,
    public whenTrue: ExprNode,
    public whenFalse: ExprNode,
    typeInfo?: TypeInfo,
  ) {
    super(addrRange, typeInfo);
  }
  toString(): string {
    return `(${this.condition.toString()} ? ${this.whenTrue.toString()} : ${this.whenFalse.toString()})`;
  }
}

// -----------------------------------------------------------------------------
//  UTILITIES
// -----------------------------------------------------------------------------
/** Helper for ReturnNode to format optional expr */
function exprToString(expr: AstNode | undefined, prefix: string): string {
  if (expr) return `${prefix} ${expr.toString()};`;
  return `${prefix};`;
}

// -----------------------------------------------------------------------------
//  END OF HighLevelAst.ts
// -----------------------------------------------------------------------------
