import {
  mergeKinds,
  narrowKinds,
  ValueKind,
  valueKinds,
} from "./ValueKinds.ts";
import { isVariadicParameter } from "./FunctionAttributes.ts";
import { convertIntegerLiteral } from "../ast/Integer.ts";
import { variableWrite } from "../ast/AstTraversal.ts";
import { isBooleanOperator } from "../ast/Condition.ts";
import { type FixedAddress, FixedAddresses } from "../ir/Storage.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
// src/analysis/TypePropagator.ts
// -----------------------------------------------------------------------------
// Performs type inference/propagation on the high-level AST.
// Fills in typeInfo for expressions, statements, and variables based on usage.
// -----------------------------------------------------------------------------

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  nullishKind,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  TryNode,
  TupleAssignmentNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  isExpressionNode,
  rewriteExpressions,
  someAst,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, FunctionType, UnaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { signatureType, typeShape } from "../types/CTypeParser.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";

interface CallTypeEvidence {
  ret?: unknown;
  returnType?: unknown;
  args?: unknown[];
  parameters?: unknown[];
  reflowInferredSignature?: boolean;
}

export interface TypePropagatorOptions {
  javascript?: boolean;
  /** Resolved register facts for this function. Individual hooks can override them. */
  arch?: ArchModel;
  getFunctionType?: (name: string) => CallTypeEvidence | null | undefined;
  /** Parse semantic typedefs while preserving their public spelling. */
  parseType?: (type: unknown) => TypeInfo | undefined;
  /** Target pointer width in bits (defaults to the common 64-bit ABI). */
  pointerBits?: number;
  /** Register-profile-aware return-register predicate. */
  isReturnRegister?: (name: string) => boolean;
  /** Register-profile-aware raw-register predicate. */
  isRegister?: (name: string) => boolean;
  /** Optional domain-specific resolver for compatible named type facts. */
  resolveTypeConstraints?: (
    types: readonly TypeInfo[],
  ) => TypeInfo | undefined;
  /** Optional domain-specific least-upper-bound resolver for value flow. */
  joinSemanticTypes?: (
    types: readonly TypeInfo[],
  ) => TypeInfo | undefined;
  /** Register-profile-aware storage alias predicate (for example x0/w0). */
  sameRegister?: (left: string, right: string) => boolean;
  /** All equivalent storage names, including the written name itself. */
  registerAliases?: (name: string) => ReadonlySet<string>;
  /** Register view width used for directional zero propagation. */
  registerBitWidth?: (name: string) => number;
  /** Optional language-specific source-literal type inference. */
  inferLiteralType?: (
    literal: ConstExpr,
  ) => TypeInfo | undefined;
}

interface ResolvedCallType {
  returnType?: TypeInfo;
  parameterTypes: Array<TypeInfo | undefined>;
}

interface TypeFacts {
  kinds: Map<string, number>;
  valueFacts: Map<string, FlowValue>;
  memoryFacts: Map<FixedAddress, MemoryValue>;
  constantFacts: Map<string, number>;
}

interface TypeFlowState extends TypeFacts {
  reachable: boolean;
  breakFacts: TypeFacts[];
  continueFacts: TypeFacts[];
}

/** Null is the bottom element for pointer-valued memory flow. */
const NULL_POINTER_FACT = Symbol("null-pointer-fact");
const NO_ORIGINAL_TYPE = Symbol("no-original-type");
type FlowValue = TypeInfo | typeof NULL_POINTER_FACT;
type MemoryValue = FlowValue | undefined;

export class TypePropagator {
  private log = new Logger("TypePropagator");
  private varTypes = new Map<string, TypeInfo>();
  // Names whose type is authoritative (r2 facts: signature params, afvj
  // declarations). Assignments never overwrite these.
  private declaredVars = new Set<string>();
  /** Types that are only ABI/display fallbacks and may be refined by use. */
  private weakVars = new Set<string>();
  private stableVars = new Set<string>();
  private parameters = new Map<string, FunctionType["parameters"][number]>();
  private declarations = new Map<string, VariableDeclNode>();
  private callTypes = new Map<string, ResolvedCallType | null>();
  private kinds = new Map<string, number>();
  private trackKinds = false;
  private varConstants = new Map<string, number>();
  private variableConstraints = new Map<string, Map<string, TypeInfo>>();
  private currentValueFacts = new Map<string, FlowValue>();
  private addresses = new FixedAddresses();
  private currentMemoryFacts = new Map<FixedAddress, MemoryValue>();
  private labelSeedFacts = new Map<string, TypeFacts>();
  private nextLabelFacts = new Map<string, TypeFacts[]>();
  private originalMemoryTypes = new WeakMap<
    MemExpr,
    TypeInfo | typeof NO_ORIGINAL_TYPE
  >();

  private readonly arch: ArchModel;
  constructor(private options: TypePropagatorOptions = {}) {
    this.arch = options.arch ?? new ArchModel();
  }

  propagate(fn: FunctionNode): void {
    this.log.info(`Propagating types for function ${fn.name}`);
    this.trackKinds = !!this.options.javascript ||
      someAst(
        fn.body,
        (node) =>
          !!nullishKind(node) ||
          node instanceof CallExpr && node.callKind === "unknown-value",
      );
    this.varTypes.clear();
    this.declaredVars.clear();
    this.weakVars.clear();
    this.stableVars.clear();
    this.parameters.clear();
    this.declarations.clear();
    this.callTypes.clear();
    this.varConstants.clear();
    this.variableConstraints.clear();
    this.currentValueFacts.clear();
    this.currentMemoryFacts.clear();
    this.labelSeedFacts.clear();
    this.nextLabelFacts.clear();
    this.addresses = new FixedAddresses();
    this.originalMemoryTypes = new WeakMap();

    // Initialize variable types from signature
    for (const param of fn.signature.parameters) {
      this.varTypes.set(param.name, param.type);
      this.parameters.set(param.name, param);
      this.stableVars.add(param.name);
      if (param.weakType) this.weakVars.add(param.name);
      else this.declaredVars.add(param.name);
    }
    // Initialize from local declarations. A weak (register-width / fallback)
    // type is a display default, not a recovered fact, so it is seeded but
    // NOT marked authoritative — inference may refine it.
    this.collectVarDecls(fn.body).forEach((v) => {
      this.varTypes.set(v.name, v.typeInfo);
      this.declarations.set(v.name, v);
      if (!this.isRegister(v.name)) this.stableVars.add(v.name);
      if (v.weakType) this.weakVars.add(v.name);
      else {
        this.declaredVars.add(v.name);
      }
    });

    this.markByteCursors(fn.body);

    // API prototypes and dereference widths constrain their producers. Run
    // to a small fixed point before forward inference so uses that appear
    // before the constraining call receive the refined type as well.
    // Bound convergence by the number of storages rather than an arbitrary
    // copy-chain depth; a storage may promote from width -> void* -> T*.
    const maxConstraintPasses = Math.max(1, this.varTypes.size * 2 + 1);
    for (let pass = 0; pass < maxConstraintPasses; pass++) {
      if (!this.collectBlockConstraints(fn.body)) break;
    }

    // Traverse the AST to a small data-flow fixed point. Forward gotos are
    // available in the same pass; backward gotos seed the next pass.
    const flowNodes = this.countFlowNodes(fn.body);
    // Label facts form a finite-height lattice. The square covers propagation
    // across a chain of back edges while every tracked storage is promoted
    // from unknown to concrete to conflicting.
    const maxFlowPasses = Math.max(8, (flowNodes + 1) ** 2 * 3);
    let flowConverged = false;
    for (let pass = 0; pass < maxFlowPasses; pass++) {
      this.currentValueFacts.clear();
      this.currentMemoryFacts.clear();
      this.varConstants.clear();
      this.nextLabelFacts.clear();
      this.inferBlock(fn.body);

      const nextSeeds = new Map<string, TypeFacts>();
      const labels = new Set([
        ...this.labelSeedFacts.keys(),
        ...this.nextLabelFacts.keys(),
      ]);
      for (const label of labels) {
        const arrivals = [...(this.nextLabelFacts.get(label) ?? [])];
        const previous = this.labelSeedFacts.get(label);
        if (previous) arrivals.push(previous);
        if (arrivals.length > 0) {
          nextSeeds.set(label, this.mergeFacts(arrivals));
        }
      }
      const converged = this.factMapsEqual(this.labelSeedFacts, nextSeeds);
      this.labelSeedFacts = nextSeeds;
      if (converged) {
        flowConverged = true;
        break;
      }
    }
    if (!flowConverged) {
      throw new Error(
        `type flow did not converge after ${maxFlowPasses} passes`,
      );
    }

    // Set return type from Return nodes if possible
    this.inferReturnType(fn);
    this.simplifySignExtensions(fn);
    // A reused machine register may carry a pointer after an integer
    // initializer. Its C storage must hold both without narrowing host pointers.
    walkAst(fn.body, (node) => {
      const { name, value } = variableWrite(node) ?? {};
      const declaration = name && this.declarations.get(name);
      if (
        !declaration || !name || !this.weakVars.has(name) ||
        !this.isRegister(name)
      ) return;
      // The opposite reuse also occurs: the first definition is a pointer,
      // but a later load puts an integer in the same machine register.
      // Retain pointer evidence at individual uses of the shared storage.
      const source =
        value instanceof BinaryExpr && value.op === BinaryOperator.SignExt
          ? value.left
          : value;
      // An incoming argument can be narrower than the register reused
      // for a subsequent load, including an as-yet untyped address.
      if (
        value instanceof MemExpr && this.isPlainInteger(value.typeInfo) &&
        this.isPlainInteger(declaration.typeInfo) &&
        this.typeSize(value.typeInfo) > this.typeSize(declaration.typeInfo) &&
        this.typeSize(value.typeInfo) === this.registerBitWidth(name)
      ) {
        declaration.typeInfo = TypeInfo.integer(
          this.registerBitWidth(name),
          false,
        );
      }
      if (
        this.typeSize(declaration.typeInfo) < 64 &&
          value?.typeInfo?.isPointer ||
        declaration.typeInfo.isPointer && (
            source instanceof MemExpr && this.isPlainInteger(source.typeInfo) &&
              this.typeSize(source.typeInfo) < this.pointerBits() ||
            // Integer results can also overwrite a call's pointer return
            // register. Keep pointer arithmetic and null assignments distinct.
            source instanceof BinaryExpr && !source.address &&
              (isBooleanOperator(source.op) || [
                BinaryOperator.And,
                BinaryOperator.Or,
                BinaryOperator.Xor,
                BinaryOperator.Shl,
                BinaryOperator.Shr,
                BinaryOperator.UShr,
              ].includes(source.op))
          )
      ) {
        declaration.typeInfo = new TypeInfo("uintptr_t", this.pointerBits());
      }
    });
  }

  // Ordinarily raw registers can hold unrelated values in different blocks.
  // A copy of an entry parameter whose only updates step a byte pointer
  // has a single storage type across loop back edges. This lets a nested
  // dereference constrain the original parameter through the initializer.
  private markByteCursors(body: BlockNode): void {
    const candidates = new Map<string, VariableDeclNode>();
    for (const decl of body.statements) {
      if (
        !(decl instanceof VariableDeclNode) || !decl.weakType ||
        !this.isRegister(decl.name) || !this.isAbiWidthType(decl.typeInfo) ||
        decl.typeInfo.size !== this.pointerBits() ||
        !(decl.initializer instanceof VarRefExpr)
      ) continue;
      const input = this.parameters.get(decl.initializer.name);
      if (
        input?.weakType && this.isAbiWidthType(input.type) &&
        input.type.size === this.pointerBits()
      ) candidates.set(decl.name, decl);
    }
    if (!candidates.size) return;
    const steps = new Set<AstNode>(),
      advanced = new Set<string>(),
      loads = new Set<string>();
    const modified = new Set<string>();
    walkAst(body, (node, parent) => {
      if (node instanceof GotoNode || node instanceof LabelNode) {
        candidates.clear();
      }
      const write = variableWrite(node);
      if (write) {
        const { name, value } = write;
        modified.add(name);
        const decl = candidates.get(name);
        if (decl && node !== decl) {
          if (
            node instanceof AssignmentNode && value instanceof BinaryExpr &&
            (value.op === BinaryOperator.Add ||
              value.op === BinaryOperator.Sub) &&
            value.left instanceof VarRefExpr && value.left.name === name &&
            value.right instanceof ConstExpr && value.right.value === 1 &&
            (!value.integer || value.integer.bits === this.pointerBits())
          ) {
            steps.add(value);
            advanced.add(name);
          } else candidates.delete(name);
        }
      }
      if (!(node instanceof VarRefExpr) || !candidates.has(node.name)) return;
      if (
        parent instanceof AssignmentNode && parent.target === node &&
          !parent.indirectStore ||
        parent instanceof BinaryExpr && steps.has(parent)
      ) return;
      if (
        parent instanceof MemExpr && parent.expr === node &&
        parent.typeInfo?.size === 8 && !parent.typeInfo.isPointer
      ) loads.add(node.name);
      else candidates.delete(node.name);
    });
    for (const [name, decl] of candidates) {
      if (
        loads.has(name) && advanced.has(name) &&
        decl.initializer instanceof VarRefExpr &&
        !modified.has(decl.initializer.name)
      ) {
        this.stableVars.add(name);
      }
    }
  }

  private simplifySignExtensions(fn: FunctionNode): void {
    const sourceWidth = (node: AstNode): number | undefined => {
      if (
        !(node instanceof ConstExpr) || typeof node.value !== "number" ||
        !Number.isInteger(node.value) || node.value < 1 || node.value > 64
      ) return undefined;
      return node.value;
    };
    rewriteExpressions(fn.body, (node) => {
      if (!(node instanceof BinaryExpr) || node.op !== BinaryOperator.SignExt) {
        return node;
      }
      const width = sourceWidth(node.right);
      if (!width) return node;
      if (
        node.left instanceof BinaryExpr &&
        node.left.op === BinaryOperator.SignExt &&
        sourceWidth(node.left.right) === width
      ) {
        return new BinaryExpr(
          node.addrRange,
          node.op,
          node.left.left,
          node.right,
          node.typeInfo,
        );
      }
      const value = node.left;
      if (
        width > 32 || !(value instanceof ConstExpr) ||
        (typeof value.value !== "number" && typeof value.value !== "bigint") ||
        (value.typeInfo?.name && !this.isPlainInteger(value.typeInfo)) ||
        value.doubleValue !== undefined || value.asciiComment
      ) return node;
      const exact = exactInteger(value.value);
      return exact === undefined ? node : new ConstExpr(
        node.addrRange,
        Number(BigInt.asIntN(width, exact)),
        node.typeInfo,
      );
    });
  }

  private collectBlockConstraints(block: BlockNode): boolean {
    let changed = false;
    for (let index = 0; index < block.statements.length; index++) {
      changed = this.collectStatementConstraints(
        block.statements[index],
        block,
        index,
      ) || changed;
    }
    return changed;
  }

  private collectStatementConstraints(
    node: AstNode,
    block: BlockNode,
    index: number,
  ): boolean {
    let changed = false;
    if (node instanceof ExprStmtNode) {
      return this.collectExpressionConstraints(node.expr, block, index);
    }
    if (node instanceof AssignmentNode) {
      changed = this.collectExpressionConstraints(node.value, block, index) ||
        changed;
      changed = this.collectExpressionConstraints(node.target, block, index) ||
        changed;

      if (node.target instanceof VarRefExpr) {
        const sourceType = this.knownExpressionTypeAtUse(
          node.value,
          block,
          index,
        );
        if (this.stableVars.has(node.target.name) && sourceType) {
          changed = this.refineVariable(node.target.name, sourceType) ||
            changed;
        }
        const targetType = this.varTypes.get(node.target.name);
        if (
          targetType && node.value instanceof VarRefExpr &&
          !this.narrowsInteger(sourceType, targetType)
        ) {
          changed = this.constrainValueAtUse(
            node.value,
            targetType,
            block,
            index,
          ) || changed;
        }
      } else if (node.target instanceof MemExpr) {
        const pointee = this.memoryValueType(node.target) ??
          this.knownExpressionTypeAtUse(node.value, block, index);
        if (pointee) {
          changed = this.constrainValueAtUse(
            node.target.expr,
            this.pointerTo(pointee),
            block,
            index,
          ) || changed;
        }
      }
      return changed;
    }
    if (node instanceof VariableDeclNode) {
      if (!node.initializer) return false;
      changed = this.collectExpressionConstraints(
        node.initializer,
        block,
        index,
      ) || changed;
      const initType = this.knownExpressionTypeAtUse(
        node.initializer,
        block,
        index,
      );
      if (initType && this.stableVars.has(node.name)) {
        changed = this.refineVariable(node.name, initType) || changed;
      }
      const declaredType = this.varTypes.get(node.name);
      if (
        declaredType && node.initializer instanceof VarRefExpr &&
        !this.narrowsInteger(initType, declaredType)
      ) {
        changed = this.constrainValueAtUse(
          node.initializer,
          declaredType,
          block,
          index,
        ) || changed;
      }
      return changed;
    }
    if (node instanceof ReturnNode) {
      return node.expr
        ? this.collectExpressionConstraints(node.expr, block, index)
        : false;
    }
    if (node instanceof ThrowNode) {
      return this.collectExpressionConstraints(node.expr, block, index);
    }
    if (node instanceof IfNode) {
      changed =
        this.collectExpressionConstraints(node.condition, block, index) ||
        changed;
      changed = this.collectBlockConstraints(node.thenBlock) || changed;
      if (node.elseBlock) {
        changed = this.collectBlockConstraints(node.elseBlock) || changed;
      }
      return changed;
    }
    if (node instanceof LoopNode) {
      if (node.init) {
        changed = this.collectStatementConstraints(node.init, block, index) ||
          changed;
      }
      if (node.condition) {
        changed = this.collectExpressionConstraints(
          node.condition,
          block,
          index,
        ) || changed;
      }
      if (node.iter) {
        changed = this.collectStatementConstraints(node.iter, block, index) ||
          changed;
      }
      return this.collectBlockConstraints(node.body) || changed;
    }
    if (node instanceof SwitchNode) {
      changed = this.collectExpressionConstraints(node.expr, block, index) ||
        changed;
      for (const switchCase of node.cases) {
        changed = this.collectBlockConstraints(switchCase.body) || changed;
      }
    }
    if (node instanceof TryNode) {
      changed = this.collectBlockConstraints(node.tryBlock) || changed;
      if (node.catchBlock) {
        changed = this.collectBlockConstraints(node.catchBlock) || changed;
      }
      if (node.finallyBlock) {
        changed = this.collectBlockConstraints(node.finallyBlock) || changed;
      }
    }
    return changed;
  }

  private collectExpressionConstraints(
    expr: AstNode | undefined,
    block: BlockNode,
    index: number,
  ): boolean {
    if (!expr) return false;
    let changed = false;
    if (expr instanceof CallExpr) {
      const signature = this.callType(expr);
      if (signature && !expr.parameterTypes) {
        expr.parameterTypes = signature.parameterTypes;
      }
      changed = this.collectExpressionConstraints(expr.callee, block, index) ||
        changed;
      changed =
        this.collectExpressionConstraints(expr.receiver, block, index) ||
        changed;
      for (let argIndex = 0; argIndex < expr.args.length; argIndex++) {
        const arg = expr.args[argIndex];
        changed = this.collectExpressionConstraints(arg, block, index) ||
          changed;
        const expected = signature?.parameterTypes[argIndex];
        if (expected) {
          changed = this.constrainValueAtUse(
            arg,
            expected,
            block,
            index,
          ) || changed;
        }
      }
      return changed;
    }
    if (expr instanceof BinaryExpr) {
      changed = this.collectExpressionConstraints(expr.left, block, index) ||
        changed;
      return this.collectExpressionConstraints(expr.right, block, index) ||
        changed;
    }
    if (expr instanceof UnaryExpr || expr instanceof CastExpr) {
      return this.collectExpressionConstraints(
        expr instanceof UnaryExpr ? expr.operand : expr.expr,
        block,
        index,
      );
    }
    if (expr instanceof ConditionalExpr) {
      changed = this.collectExpressionConstraints(
        expr.condition,
        block,
        index,
      ) || changed;
      changed = this.collectExpressionConstraints(
        expr.whenTrue,
        block,
        index,
      ) || changed;
      return this.collectExpressionConstraints(
        expr.whenFalse,
        block,
        index,
      ) || changed;
    }
    if (expr instanceof MemberAccessExpr) {
      return this.collectExpressionConstraints(expr.object, block, index);
    }
    if (expr instanceof ArrayAccessExpr) {
      changed = this.collectExpressionConstraints(expr.array, block, index) ||
        changed;
      return this.collectExpressionConstraints(expr.index, block, index) ||
        changed;
    }
    if (expr instanceof MemExpr) {
      const pointee = this.memoryValueType(expr);
      return pointee
        ? this.constrainValueAtUse(
          expr.expr,
          this.pointerTo(pointee),
          block,
          index,
        )
        : this.collectExpressionConstraints(expr.expr, block, index);
    }
    return false;
  }

  // Storing the low byte of a wider integer says nothing about whether
  // its other bits matter. A later comparison may still test the full word.
  private narrowsInteger(
    source: TypeInfo | undefined,
    target: TypeInfo,
  ): boolean {
    return this.isPlainInteger(source) && this.isPlainInteger(target) &&
      this.typeSize(source) > this.typeSize(target);
  }

  /** Constrain the source-level storage that reaches this particular use. */
  private constrainValueAtUse(
    expr: AstNode | undefined,
    expected: TypeInfo,
    block: BlockNode,
    index: number,
    seen = new Set<string>(),
  ): boolean {
    if (expr instanceof CastExpr) return false; // an explicit cast is a boundary
    if (
      expr instanceof BinaryExpr && expr.integer &&
      [BinaryOperator.Add, BinaryOperator.Sub].includes(expr.op) &&
      expected.isPointer &&
      !this.knownExpressionTypeAtUse(expr.right, block, index)?.isPointer
    ) {
      expr.address = { bits: this.pointerBits(), unit: "bytes" };
      return this.constrainValueAtUse(expr.left, expected, block, index, seen);
    }
    if (!(expr instanceof VarRefExpr)) return false;
    if (seen.has(expr.name)) return false;
    seen.add(expr.name);

    if (this.stableVars.has(expr.name)) {
      const wasWeak = this.weakVars.has(expr.name);
      let changed = this.refineVariable(expr.name, expected);
      if (!wasWeak) return changed;
      const reaching = this.reachingValue(block, index, expr.name);
      if (reaching) {
        changed = this.constrainValueAtUse(
          reaching.value,
          expected,
          block,
          reaching.index,
          seen,
        ) || changed;
      }
      return changed;
    }

    const reaching = this.reachingValue(block, index, expr.name);
    if (reaching) {
      return this.constrainValueAtUse(
        reaching.value,
        expected,
        block,
        reaching.index,
        seen,
      );
    }
    return false;
  }

  /** Last same-block assignment is a safe, path-local reaching definition. */
  private reachingValue(
    block: BlockNode,
    before: number,
    name: string,
  ): { value: AstNode; index: number } | undefined {
    for (let index = before - 1; index >= 0; index--) {
      const stmt = block.statements[index];
      if (
        stmt instanceof AssignmentNode &&
        stmt.target instanceof VarRefExpr &&
        this.sameRegister(stmt.target.name, name)
      ) {
        if (
          stmt.value instanceof VarRefExpr &&
          this.sameRegister(stmt.value.name, name)
        ) {
          return undefined;
        }
        return { value: stmt.value, index };
      }
      if (
        stmt instanceof VariableDeclNode && this.sameRegister(stmt.name, name)
      ) {
        return stmt.initializer
          ? { value: stmt.initializer, index }
          : undefined;
      }
      if (
        stmt instanceof IfNode || stmt instanceof LoopNode ||
        stmt instanceof SwitchNode || stmt instanceof TryNode ||
        stmt instanceof GotoNode ||
        stmt instanceof LabelNode || stmt instanceof ReturnNode ||
        stmt instanceof ThrowNode ||
        stmt instanceof BreakNode || stmt instanceof ContinueNode
      ) {
        // A flattened backward scan cannot prove which definition leaves a
        // preceding control-flow region or crosses a control-flow boundary.
        // Stop rather than inventing a reaching definition.
        return undefined;
      }
    }
    return undefined;
  }

  private knownExpressionType(
    expr: AstNode | undefined,
  ): TypeInfo | undefined {
    if (!expr) return undefined;
    if (expr instanceof VarRefExpr) {
      return this.varTypes.get(expr.name) ?? expr.typeInfo;
    }
    if (expr instanceof CallExpr) {
      return expr.typeInfo ??
        this.callType(expr)?.returnType;
    }
    if (expr instanceof CastExpr) return expr.toType;
    if (expr instanceof MemExpr) return this.memoryValueType(expr);
    if (expr instanceof ConstExpr) {
      return expr.typeInfo ?? this.inferConstType(expr);
    }
    return expr.typeInfo;
  }

  private knownExpressionTypeAtUse(
    expr: AstNode | undefined,
    block: BlockNode,
    index: number,
  ): TypeInfo | undefined {
    if (!(expr instanceof VarRefExpr) || this.stableVars.has(expr.name)) {
      return this.knownExpressionType(expr);
    }
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      const stmt = block.statements[cursor];
      if (
        stmt instanceof AssignmentNode &&
        stmt.target instanceof VarRefExpr &&
        this.sameRegister(stmt.target.name, expr.name)
      ) {
        return this.knownExpressionTypeAtUse(stmt.value, block, cursor);
      }
      if (
        this.isReturnRegister(expr.name) && stmt instanceof ExprStmtNode &&
        stmt.expr instanceof CallExpr
      ) {
        return this.knownExpressionType(stmt.expr);
      }
      if (
        stmt instanceof IfNode || stmt instanceof LoopNode ||
        stmt instanceof SwitchNode || stmt instanceof TryNode
      ) {
        return this.knownExpressionType(expr);
      }
    }
    return this.knownExpressionType(expr);
  }

  private memoryValueType(expr: MemExpr): TypeInfo | undefined {
    // MemExpr.typeInfo describes the value loaded from/stored through the
    // address, not the address itself. A pointer-valued load must therefore
    // remain a pointer (for example, loading `char *` from `char **`).
    if (!this.originalMemoryTypes.has(expr)) {
      this.originalMemoryTypes.set(
        expr,
        expr.typeInfo ?? NO_ORIGINAL_TYPE,
      );
    }
    const original = this.originalMemoryTypes.get(expr);
    return original === NO_ORIGINAL_TYPE ? undefined : original;
  }

  private pointerTo(type: TypeInfo | undefined): TypeInfo {
    const pointee = type ?? new TypeInfo("void", 0);
    return TypeInfo.pointer(pointee, this.pointerBits(), `${pointee.name} *`);
  }

  private refineVariable(name: string, expected: TypeInfo): boolean {
    if (!expected?.name) return false;
    const current = this.varTypes.get(name);
    // A register or spill holding an array expression carries its
    // address. The array declaration itself retains its extent.
    if (expected.isArray && !current?.isArray && this.weakVars.has(name)) {
      if (
        !expected.underlyingType || expected.underlyingType.isArray ||
        current?.size !== this.pointerBits()
      ) return false;
      expected = this.pointerTo(expected.underlyingType);
    }
    let replacement = expected;
    let addedConstraint = false;
    if (this.weakVars.has(name)) {
      if (this.isAbiWidthType(expected)) return false;
      let constraints = this.variableConstraints.get(name);
      if (!constraints) {
        constraints = new Map();
        this.variableConstraints.set(name, constraints);
      }
      const key = `${expected.name}|${expected.isPointer}`;
      addedConstraint = !constraints.has(key);
      constraints.set(key, expected);
      replacement = this.resolveVariableConstraints(constraints) ?? expected;
    } else if (current?.name) {
      // Explicit/debug declarations are authoritative boundaries.
      return false;
    }

    const changed = !this.sameType(current, replacement);
    if (!changed) return addedConstraint;
    this.varTypes.set(name, replacement);
    const parameter = this.parameters.get(name);
    if (parameter) parameter.type = replacement;
    const declaration = this.declarations.get(name);
    if (declaration) declaration.typeInfo = replacement;
    this.declaredVars.add(name);
    this.stableVars.add(name);
    return true;
  }

  private resolveVariableConstraints(
    constraints: Map<string, TypeInfo>,
  ): TypeInfo | undefined {
    const values = Array.from(constraints.values()).sort((left, right) =>
      String(left.name).localeCompare(String(right.name))
    );
    return this.mergeTypes(values, this.options.resolveTypeConstraints);
  }

  private sameType(
    left: TypeInfo | undefined,
    right: TypeInfo | undefined,
  ): boolean {
    return left?.name === right?.name &&
      !!left?.isPointer === !!right?.isPointer;
  }

  private isAbiWidthType(type: TypeInfo | undefined): boolean {
    return /^u?int(?:8|16|32|64|128)_t$/.test(type?.name || "");
  }

  private isVoidPointer(type: TypeInfo | undefined): boolean {
    return !!type?.isPointer && /^void\s*\*/.test(type.name);
  }

  private conflictingPointer(): TypeInfo {
    const type = this.pointerTo(undefined);
    type.conflictingPointerTypes = true;
    return type;
  }

  private inferBlock(
    block: BlockNode,
    incoming: TypeFacts = {
      valueFacts: new Map<string, FlowValue>(),
      memoryFacts: new Map<FixedAddress, MemoryValue>(),
      kinds: new Map(),
      constantFacts: new Map<string, number>(),
    },
    initiallyReachable = true,
  ): TypeFlowState {
    const previousValueFacts = this.currentValueFacts;
    const previousMemoryFacts = this.currentMemoryFacts;
    const previousKinds = this.kinds;
    const previousConstantFacts = this.varConstants;
    let facts = this.cloneFacts(incoming);
    let reachable = initiallyReachable;
    // Structuring may leave sibling returns in a flattened list after a
    // return. Preserve those historical alternatives, but not statements
    // made unreachable by an explicit transfer such as goto/break/continue.
    let explicitlyUnreachable = !initiallyReachable;
    const breakFacts: TypeFacts[] = [];
    const continueFacts: TypeFacts[] = [];

    for (const node of block.statements) {
      if (node instanceof LabelNode) {
        const arrivals = [...(this.nextLabelFacts.get(node.name) ?? [])];
        const seed = this.labelSeedFacts.get(node.name);
        if (seed) arrivals.push(seed);
        if (reachable) arrivals.push(facts);
        if (arrivals.length > 0) {
          facts = this.mergeFacts(arrivals);
          reachable = true;
          explicitlyUnreachable = false;
        }
        continue;
      }
      if (!reachable) {
        // Multiple returns may appear linearly after structuring even though
        // each belongs to a distinct native path. Type all of them without
        // reviving the terminated flow.
        if (node instanceof ReturnNode && !explicitlyUnreachable) {
          this.setCurrentFacts(this.cloneFacts(facts));
          this.inferStmt(node);
        } else if (node instanceof ReturnNode) {
          node.flowUnreachable = true;
        }
        continue;
      }

      if (node instanceof BlockNode && this.trackKinds && !node.breakLabel) {
        const flow = this.inferBlock(node, facts);
        breakFacts.push(...flow.breakFacts);
        continueFacts.push(...flow.continueFacts);
        reachable = flow.reachable;
        facts = this.factsFromFlow(flow);
        continue;
      }
      if (node instanceof IfNode) {
        this.setCurrentFacts(this.cloneFacts(facts));
        this.inferExpr(node.condition);
        const staticCondition = this.staticConditionTruth(node.condition);
        let thenFlow: TypeFlowState;
        let elseFlow: TypeFlowState;
        if (staticCondition === true) {
          thenFlow = this.inferBlock(node.thenBlock, facts);
          if (node.elseBlock) this.markReturnsUnreachable(node.elseBlock);
          elseFlow = this.unreachableFlow(facts);
        } else if (staticCondition === false) {
          this.markReturnsUnreachable(node.thenBlock);
          thenFlow = this.unreachableFlow(facts);
          elseFlow = node.elseBlock
            ? this.inferBlock(node.elseBlock, facts)
            : this.flowFromFacts(facts);
        } else {
          const edge = (taken: boolean) => {
            if (!this.trackKinds) return facts;
            const kinds = new Map(facts.kinds);
            narrowKinds(
              node.condition,
              kinds,
              taken,
              !!this.options.javascript,
            );
            return { ...facts, kinds };
          };
          thenFlow = this.inferBlock(node.thenBlock, edge(true));
          elseFlow = node.elseBlock
            ? this.inferBlock(node.elseBlock, edge(false))
            : this.flowFromFacts(edge(false));
        }
        breakFacts.push(...thenFlow.breakFacts, ...elseFlow.breakFacts);
        continueFacts.push(
          ...thenFlow.continueFacts,
          ...elseFlow.continueFacts,
        );
        const outgoing = [thenFlow, elseFlow].filter((flow) => flow.reachable);
        reachable = outgoing.length > 0;
        if (reachable) {
          facts = this.mergeFacts(
            outgoing.map((flow) => this.factsFromFlow(flow)),
          );
        }
        continue;
      }
      if (node instanceof LoopNode) {
        this.setCurrentFacts(facts);
        if (node.init) this.inferStmt(node.init);
        const entryFacts = this.cloneFacts(facts);
        const staticCondition = this.staticConditionTruth(node.condition);
        if (
          node.loopType !== LoopType.DoWhile && staticCondition === false
        ) {
          if (node.condition) this.inferExpr(node.condition);
          facts = entryFacts;
          continue;
        }
        const headerInputs: TypeFacts[] = [entryFacts];
        const exits: TypeFacts[] = node.loopType === LoopType.DoWhile ||
            staticCondition === true
          ? []
          : [entryFacts];
        const loopNodes = this.countFlowNodes(node.body) + 1;
        const maxLoopPasses = Math.max(8, (loopNodes + 1) ** 2 * 3);
        let loopConverged = false;
        for (let pass = 0; pass < maxLoopPasses; pass++) {
          const headerFacts = this.mergeFacts(headerInputs);
          this.setCurrentFacts(this.cloneFacts(headerFacts));
          if (node.condition) this.inferExpr(node.condition);
          const bodyFlow = this.inferBlock(node.body, headerFacts);
          exits.push(...bodyFlow.breakFacts);

          const iterInputs: TypeFacts[] = [...bodyFlow.continueFacts];
          if (bodyFlow.reachable) {
            iterInputs.push(this.factsFromFlow(bodyFlow));
          }
          if (iterInputs.length === 0) {
            loopConverged = true;
            break;
          }

          const iteratedFacts = this.mergeFacts(iterInputs);
          if (node.iter) {
            this.setCurrentFacts(iteratedFacts);
            this.inferStmt(node.iter);
          }
          // A literal-true loop has no condition-false edge. Its only
          // reachable successor is an explicit break. Conversely, a
          // literal-false do/while exits after its first iteration.
          if (staticCondition !== true) exits.push(iteratedFacts);
          if (staticCondition === false) {
            loopConverged = true;
            break;
          }
          headerInputs.push(iteratedFacts);
          const nextHeader = this.mergeFacts(headerInputs);
          if (this.factsEqual(headerFacts, nextHeader)) {
            loopConverged = true;
            break;
          }
        }
        if (!loopConverged) {
          throw new Error(
            `loop type flow did not converge after ${maxLoopPasses} passes`,
          );
        }
        reachable = exits.length > 0;
        if (reachable) facts = this.mergeFacts(exits);
        else if (staticCondition === true) explicitlyUnreachable = true;
        continue;
      }
      if (node instanceof SwitchNode) {
        this.setCurrentFacts(this.cloneFacts(facts));
        this.inferExpr(node.expr);
        const entryFacts = this.cloneFacts(facts);
        const outgoing: TypeFacts[] = node.cases.some((switchCase) =>
            switchCase.label === "default"
          )
          ? []
          : [entryFacts];
        let fallthrough: TypeFacts | undefined;
        for (const switchCase of node.cases) {
          const caseInput = fallthrough
            ? this.mergeFacts([entryFacts, fallthrough])
            : entryFacts;
          const caseFlow = this.inferBlock(switchCase.body, caseInput);
          outgoing.push(...caseFlow.breakFacts);
          continueFacts.push(...caseFlow.continueFacts);
          fallthrough = caseFlow.reachable
            ? this.factsFromFlow(caseFlow)
            : undefined;
        }
        if (fallthrough) outgoing.push(fallthrough);
        reachable = outgoing.length > 0;
        if (reachable) facts = this.mergeFacts(outgoing);
        continue;
      }
      if (node instanceof TryNode) {
        const entryFacts = this.cloneFacts(facts);
        const tryFlow = this.inferBlock(node.tryBlock, entryFacts);
        const catchFlow = node.catchBlock
          ? this.inferBlock(node.catchBlock, entryFacts)
          : this.unreachableFlow(entryFacts);
        breakFacts.push(...tryFlow.breakFacts, ...catchFlow.breakFacts);
        continueFacts.push(
          ...tryFlow.continueFacts,
          ...catchFlow.continueFacts,
        );
        const outgoing = [tryFlow, catchFlow]
          .filter((flow) => flow.reachable)
          .map((flow) => this.factsFromFlow(flow));
        reachable = outgoing.length > 0;
        if (reachable) facts = this.mergeFacts(outgoing);
        if (node.finallyBlock) {
          const finalFlow = this.inferBlock(
            node.finallyBlock,
            facts,
            reachable,
          );
          breakFacts.push(...finalFlow.breakFacts);
          continueFacts.push(...finalFlow.continueFacts);
          reachable = finalFlow.reachable;
          facts = this.factsFromFlow(finalFlow);
        }
        continue;
      }
      if (node instanceof GotoNode) {
        const arrivals = this.nextLabelFacts.get(node.label) ?? [];
        arrivals.push(this.cloneFacts(facts));
        this.nextLabelFacts.set(node.label, arrivals);
        reachable = false;
        explicitlyUnreachable = true;
        continue;
      }
      if (node instanceof BreakNode) {
        breakFacts.push(this.cloneFacts(facts));
        reachable = false;
        explicitlyUnreachable = true;
        continue;
      }
      if (node instanceof ContinueNode) {
        continueFacts.push(this.cloneFacts(facts));
        reachable = false;
        explicitlyUnreachable = true;
        continue;
      }

      // The block owns these maps. Flow edges take snapshots when they
      // leave it, so straight-line statements can update the maps in place.
      this.setCurrentFacts(facts);
      this.inferStmt(node);
      if (node instanceof ReturnNode) {
        reachable = false;
        explicitlyUnreachable = false;
      } else if (node instanceof ThrowNode) {
        reachable = false;
        explicitlyUnreachable = true;
      }
    }

    this.currentValueFacts = previousValueFacts;
    this.currentMemoryFacts = previousMemoryFacts;
    this.kinds = previousKinds;
    this.varConstants = previousConstantFacts;
    return {
      ...facts,
      reachable,
      breakFacts,
      continueFacts,
    };
  }

  private inferStmt(node: AstNode): void {
    if (node instanceof TupleAssignmentNode) {
      this.inferExpr(node.value);
      for (const target of node.targets) {
        if (target instanceof VarRefExpr) {
          this.invalidateValueFacts(target.name);
        }
      }
    } else if (node instanceof ExprStmtNode) {
      this.inferExpr(node.expr);
    } else if (node instanceof AssignmentNode) {
      const dst = this.inferExpr(node.target);
      // A plain destination is a write, not a read of the previous value.
      if (node.target instanceof VarRefExpr && !node.indirectStore) {
        delete node.target.flowKinds;
      }
      const src = this.inferExpr(node.value);
      if (node.target instanceof VarRefExpr) {
        const constant = this.constantValue(node.value);
        this.invalidateValueFacts(node.target.name);
        if (this.trackKinds && !node.indirectStore) {
          this.kinds.set(node.target.name, valueKinds(node.value));
        }
        if (constant === undefined) this.varConstants.delete(node.target.name);
        else this.varConstants.set(node.target.name, constant);
        this.recordValueFact(
          node.target.name,
          src,
          nullishKind(node.value) === "null" ||
            (!this.options.javascript && constant === 0),
        );
      }
      if (node.target instanceof MemExpr && src) {
        const key = this.memoryKey(node.target);
        if (key) {
          const bits = this.memoryValueType(node.target)?.size ?? src.size;
          for (const [other, value] of this.currentMemoryFacts) {
            if (other === key || other.base !== key.base) continue;
            const distance = other.offset - key.offset;
            const width = distance > 0
              ? bits
              : value === NULL_POINTER_FACT
              ? this.pointerBits()
              : value?.size;
            if (!width || Math.abs(distance) * 8 < width) {
              this.currentMemoryFacts.delete(other);
            }
          }
          if (bits && src.size && bits !== src.size) {
            this.currentMemoryFacts.delete(key);
          } else if (
            nullishKind(node.value) === "null" ||
            (!this.options.javascript && this.constantValue(node.value) === 0)
          ) {
            const previous = this.currentMemoryFacts.get(key);
            this.currentMemoryFacts.set(
              key,
              previous && previous !== NULL_POINTER_FACT &&
                previous.isPointer
                ? previous
                : NULL_POINTER_FACT,
            );
          } else {
            this.currentMemoryFacts.set(key, src);
          }
        }
      }
      node.typeInfo = src;
    } else if (node instanceof ReturnNode) {
      if (node.expr) {
        const t = this.inferExpr(node.expr);
        node.typeInfo = t;
        const value = this.constantValue(node.expr);
        node.flowZero = value === undefined ? undefined : value === 0;
        const kinds = valueKinds(node.expr);
        node.flowNull = kinds === ValueKind.Null
          ? true
          : kinds & (ValueKind.Unknown | ValueKind.Missing | ValueKind.Null)
          ? undefined
          : false;
      }
      node.flowUnreachable = false;
    } else if (node instanceof ThrowNode) {
      node.typeInfo = this.inferExpr(node.expr);
    } else if (node instanceof VariableDeclNode) {
      let initType: TypeInfo | undefined;
      let constant: number | undefined;
      if (node.initializer) {
        initType = this.inferExpr(node.initializer);
        node.initializer.typeInfo = initType;
        constant = this.constantValue(node.initializer);
      }
      const nullInit = nullishKind(node.initializer) === "null" ||
        (!this.options.javascript && constant === 0);
      this.invalidateValueFacts(node.name);
      if (this.trackKinds && node.initializer) {
        this.kinds.set(node.name, valueKinds(node.initializer));
      }
      if (constant !== undefined) this.varConstants.set(node.name, constant);
      if (node.initializer) {
        // A lifted pointer must fit the host when the recovered C is compiled;
        // its target register width remains an independent machine fact.
        if (
          node.weakType && initType?.isPointer &&
          !node.typeInfo.isPointer
        ) {
          node.typeInfo = new TypeInfo("uintptr_t", this.pointerBits());
          this.varTypes.set(node.name, node.typeInfo);
          this.recordValueFact(node.name, initType, nullInit);
          return;
        }
        // Refine a weak (register-width) declaration from its initializer: a
        // local initialized with a comparison is a Bool, and one initialized
        // with a decoded string literal is a String, not an int64_t.
        if (
          initType && node.weakType &&
          (this.isBooleanType(initType) || initType?.name === "String")
        ) {
          node.typeInfo = initType;
          this.varTypes.set(node.name, initType);
          this.declaredVars.add(node.name);
          this.recordValueFact(
            node.name,
            initType,
            nullInit,
          );
          return;
        }
      }
      this.varTypes.set(node.name, node.typeInfo);
      this.recordValueFact(
        node.name,
        initType,
        nullInit,
      );
    }
  }

  private inferExpr(expr: AstNode): TypeInfo {
    const special = nullishKind(expr);
    if (special) return expr.typeInfo ??= new TypeInfo(special, 0);
    if (expr instanceof ConstExpr) {
      const literalType = this.options.inferLiteralType?.(expr);
      if (literalType) return expr.typeInfo = literalType;
      const t =
        typeof expr.value === "string" && this.isPlainInteger(expr.typeInfo)
          ? this.inferConstType(expr)
          : expr.typeInfo ?? this.inferConstType(expr);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof VarRefExpr) {
      expr.flowKinds = this.kinds.get(expr.name);
      // Known fact (declaration/param/assignment) wins, then any type the
      // structurer already attached; int32 is only a display default and is
      // never recorded in the variable-type map.
      const declared = this.varTypes.get(expr.name);
      const evidence = this.valueFactForName(expr.name);
      const acceptsFlowFact = this.weakVars.has(expr.name) ||
        !this.declaredVars.has(expr.name) || this.isVoidPointer(declared);
      const usableEvidence = acceptsFlowFact && evidence &&
        evidence !== NULL_POINTER_FACT &&
        (!this.isVoidPointer(declared) || evidence?.isPointer);
      const t = usableEvidence
        ? evidence
        : declared ?? expr.typeInfo ?? TypeInfo.integer(32);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof MemberAccessExpr) {
      const objT = this.inferExpr(expr.object);
      // Source-aware lifters (CIL/Dalvik) can attach an exact field/property
      // type even when the native struct database has no matching owner.
      // Preserve that fact; the receiver type is only a last-resort fallback.
      return expr.typeInfo ?? (expr.typeInfo = objT);
    }
    if (expr instanceof ArrayAccessExpr) {
      const arrT = this.inferExpr(expr.array);
      this.inferExpr(expr.index);
      if (arrT.isPointer || arrT.isArray) {
        expr.typeInfo = arrT.underlyingType || TypeInfo.integer(8);
        return expr.typeInfo;
      }
      return expr.typeInfo = arrT;
    }
    if (expr instanceof MemExpr) {
      const pointerType = this.inferExpr(expr.expr);
      const key = this.memoryKey(expr);
      const fact = key ? this.currentMemoryFacts.get(key) : undefined;
      const original = this.memoryValueType(expr);
      const pointee = (fact === NULL_POINTER_FACT ||
          original?.size && fact?.size && original.size !== fact.size
        ? undefined
        : fact) ||
        original ||
        (pointerType.isPointer ? pointerType.underlyingType : undefined);
      return expr.typeInfo = pointee ?? TypeInfo.integer(32);
    }
    if (expr instanceof UnaryExpr) {
      const ot = this.inferExpr(expr.operand);
      if (expr.op === UnaryOperator.AddressOf) {
        expr.address = {
          ...expr.address,
          bits: this.pointerBits(),
          unit: "bytes",
        };
        return expr.typeInfo = this.pointerTo(ot);
      }
      // Logical negation yields a boolean regardless of its operand's type.
      if (expr.op === UnaryOperator.LogicalNot) {
        return expr.typeInfo = TypeInfo.boolean();
      }
      expr.typeInfo = ot;
      return ot;
    }
    if (expr instanceof BinaryExpr) {
      // An untyped bit mask takes its interpretation from the other
      // operand. An explicit unsigned mask must keep its own spelling.
      if (
        expr.op === BinaryOperator.Xor || expr.op === BinaryOperator.And ||
        expr.op === BinaryOperator.Or
      ) {
        const mask = expr.left instanceof ConstExpr ? expr.left : expr.right;
        if (
          mask instanceof ConstExpr && typeof mask.value === "bigint" &&
          !mask.typeInfo && !mask.integer
        ) {
          const type = this.knownExpressionType(
            mask === expr.left ? expr.right : expr.left,
          );
          if (type?.size === 64 && this.isPlainInteger(type)) {
            mask.typeInfo = type;
          }
        }
      }
      const lt = this.inferExpr(expr.left);
      const rt = this.inferExpr(expr.right);
      if (expr.op === BinaryOperator.And) {
        const address = expr.left.address
          ? expr.left
          : expr.right.address
          ? expr.right
          : undefined;
        const mask = address === expr.left ? expr.right : expr.left;
        if (
          address?.address && mask instanceof ConstExpr &&
          typeof mask.value !== "string" && exactInteger(mask.value) ===
            (1n << BigInt(address.address.bits)) - 1n
        ) expr.address = address.address;
      }
      if (
        expr.integer &&
        [BinaryOperator.Add, BinaryOperator.Sub].includes(expr.op) &&
        (lt.isPointer ||
          expr.op === BinaryOperator.Add && rt.isPointer)
      ) {
        expr.address = { bits: this.pointerBits(), unit: "bytes" };
      }
      // Comparisons and logical connectives are boolean-valued.
      if (isBooleanOperator(expr.op)) {
        this.recoverUnsignedSignBiasComparison(expr);
        return expr.typeInfo = TypeInfo.boolean();
      }
      let res: TypeInfo;
      if (
        expr.op === BinaryOperator.SignExt && !lt.isPointer &&
        this.typeSize(lt) < (expr.integer?.bits ?? 64)
      ) {
        // The operand can be a narrow view. The extended value is not.
        res = TypeInfo.integer(expr.integer?.bits ?? 64);
      } else if (lt.isPointer) {
        res = lt;
      } else if (rt.isPointer) {
        res = rt;
      } else if (lt?.name && lt.name === rt?.name) {
        res = lt;
      } else {
        // promote to primitive of max size
        const lsz = this.typeSize(lt);
        const rsz = this.typeSize(rt);
        res = TypeInfo.integer(Math.max(lsz, rsz));
      }
      expr.typeInfo = res;
      return res;
    }
    if (expr instanceof ConditionalExpr) {
      this.inferExpr(expr.condition);
      const incoming = this.kinds;
      const arm = (value: ExprNode, taken: boolean) => {
        if (this.trackKinds) {
          this.kinds = new Map(incoming);
          narrowKinds(
            expr.condition,
            this.kinds,
            taken,
            !!this.options.javascript,
          );
        }
        return this.inferExpr(value);
      };
      const whenTrue = arm(expr.whenTrue, true);
      const whenFalse = arm(expr.whenFalse, false);
      this.kinds = incoming;
      const staticCondition = this.staticConditionTruth(expr.condition);
      const isNull = (value: ExprNode) =>
        nullishKind(value) === "null" ||
        (!this.options.javascript && this.constantValue(value) === 0);
      const trueIsNull = isNull(expr.whenTrue);
      const falseIsNull = isNull(expr.whenFalse);
      const result = staticCondition === true
        ? whenTrue
        : staticCondition === false
        ? whenFalse
        : trueIsNull
        ? whenFalse
        : falseIsNull
        ? whenTrue
        : this.joinTypes(whenTrue, whenFalse) ?? whenTrue ?? whenFalse;
      expr.typeInfo = result;
      return result;
    }
    if (expr instanceof CallExpr) {
      if (expr.callee) this.inferExpr(expr.callee);
      if (expr.receiver) this.inferExpr(expr.receiver);
      for (const arg of expr.args) this.inferExpr(arg);
      const signature = this.callType(expr);
      expr.args = expr.args.map((arg, index) =>
        convertIntegerLiteral(arg, signature?.parameterTypes[index])
      );
      const known = expr.typeInfo ||
        signature?.returnType;
      if (known) {
        expr.typeInfo = known;
        return known;
      }
      const fallback = TypeInfo.integer(32);
      expr.typeInfo = fallback;
      return fallback;
    }
    if (expr instanceof CastExpr) {
      expr.typeInfo = expr.toType;
      const source = this.inferExpr(expr.expr);
      if (
        expr.registerTruncation && expr.expr.address &&
        this.typeSize(expr.toType) >= expr.expr.address.bits
      ) {
        expr.address = expr.expr.address;
        expr.typeInfo = source;
      }
      expr.expr = convertIntegerLiteral(expr.expr, expr.toType);
      return expr.typeInfo;
    }
    // default
    return expr.typeInfo ?? TypeInfo.integer(32);
  }

  /** ESIL encodes unsigned 64-bit ordering by biasing a signed comparison. */
  private recoverUnsignedSignBiasComparison(expr: BinaryExpr): void {
    if (!["<", "<=", ">", ">="].includes(expr.op)) return;
    const signed64 = (type: TypeInfo | undefined): boolean =>
      type?.name === "int64_t" && type.size === 64 &&
      !type.isPointer && !type.isArray;
    const unbias = (biased: ExprNode): ExprNode | undefined => {
      if (
        !(biased instanceof BinaryExpr) || biased.op !== BinaryOperator.Xor ||
        !signed64(biased.typeInfo)
      ) return undefined;
      for (
        const [value, mask] of [[biased.left, biased.right], [
          biased.right,
          biased.left,
        ]]
      ) {
        if (
          !(mask instanceof ConstExpr) || typeof mask.value !== "bigint" ||
          (mask.value !== 0x8000000000000000n &&
            mask.value !== -0x8000000000000000n) ||
          !signed64(value.typeInfo) ||
          (mask.typeInfo?.name && !signed64(mask.typeInfo))
        ) continue;
        return value;
      }
      return undefined;
    };
    const left = unbias(expr.left);
    const right = unbias(expr.right);
    if (!left || !right) return;
    const unsigned = TypeInfo.integer(64, false);
    expr.left = new CastExpr(left.addrRange, unsigned, left);
    expr.right = new CastExpr(right.addrRange, unsigned, right);
  }

  private callType(expr: CallExpr): ResolvedCallType | undefined {
    if (expr.callee) return undefined;
    if (expr.callKind === "syscall" || expr.callKind === "pure-intrinsic") {
      return {
        returnType: expr.typeInfo,
        parameterTypes: expr.parameterTypes ?? [],
      };
    }
    return this.lookupCallType(expr.func);
  }

  private lookupCallType(name: string): ResolvedCallType | undefined {
    const cached = this.callTypes.get(name);
    if (cached !== undefined) return cached ?? undefined;
    const ftype = this.options.getFunctionType?.(name);
    if (!ftype || typeof ftype !== "object") {
      this.callTypes.set(name, null);
      return undefined;
    }
    const returnType = this.parseType(ftype.ret ?? ftype.returnType);
    const args = Array.isArray(ftype.args)
      ? ftype.args
      : Array.isArray(ftype.parameters)
      ? ftype.parameters
      : [];
    const parameterTypes: ResolvedCallType["parameterTypes"] = [];
    if (!ftype.reflowInferredSignature) {
      for (const arg of args) {
        if (isVariadicParameter(arg)) break;
        parameterTypes.push(this.parseType(
          arg && typeof arg === "object" && "type" in arg
            ? arg.type ?? arg
            : arg,
        ));
      }
    }
    const resolved = { returnType, parameterTypes };
    this.callTypes.set(name, resolved);
    return resolved;
  }

  private parseType(type: unknown): TypeInfo | undefined {
    return signatureType(type, this.pointerBits(), this.options.parseType);
  }

  private isBooleanType(t: TypeInfo | undefined): boolean {
    return t?.name === "bool" || t?.name === "Bool" ||
      t?.name === "Boolean" || t?.name === "int1_t";
  }

  private typeSize(t: TypeInfo | undefined): number {
    return typeof t?.size === "number" && t.size > 0 ? t.size : 32;
  }

  /** A non-pointer, non-array integer type (excludes float/double, structs). */
  private isPlainInteger(t: TypeInfo | undefined): boolean {
    if (!t || t.isPointer || t.isArray) return false;
    const name = (t.name || "").toLowerCase();
    return /^(?:unsigned |signed )?(?:u?int(?:8|16|32|64)?_t|char|short|int|long(?: long)?|size_t|ssize_t|ptrdiff_t|bool)$/
      .test(name);
  }

  private pointerBits(): number {
    const bits = Number(this.options.pointerBits);
    return Number.isFinite(bits) && bits > 0 ? bits : 64;
  }

  private isReturnRegister(name: string): boolean {
    return this.options.isReturnRegister?.(name) ??
      this.arch.isPrimaryReturnRegister(name);
  }

  private isRegister(name: string): boolean {
    return this.options.isRegister?.(name) ?? this.arch.isRegister(name);
  }

  private sameRegister(left: string, right: string): boolean {
    return this.options.sameRegister?.(left, right) ??
      this.arch.sameRegister(left, right);
  }

  private aliases(name: string): ReadonlySet<string> | undefined {
    // A caller supplying only equality may know aliases absent from the model.
    return this.options.registerAliases?.(name) ??
      (this.options.sameRegister ? undefined : this.arch.aliasesOf(name));
  }

  private recordValueFact(
    name: string,
    valueType: TypeInfo | undefined,
    isNull: boolean,
  ): void {
    const declared = this.varTypes.get(name);
    const acceptsFlowFact = this.weakVars.has(name) ||
      !this.declaredVars.has(name) || this.isVoidPointer(declared);
    if (!acceptsFlowFact) return;
    const fact = isNull
      ? NULL_POINTER_FACT
      : this.isVoidPointer(declared)
      ? valueType?.isPointer ? valueType : declared
      : valueType;
    if (fact) this.currentValueFacts.set(name, fact);
  }

  private invalidateValueFacts(name: string): void {
    this.kinds.delete(name);
    // The profile already indexes the aliases of a write. Avoid comparing
    // against every live register and local at every step of the fixed point.
    const aliases = this.aliases(name);
    if (aliases) {
      for (const alias of aliases) {
        this.kinds.delete(alias);
        this.currentValueFacts.delete(alias);
        this.varConstants.delete(alias);
      }
      return;
    }
    for (const existing of this.currentValueFacts.keys()) {
      if (this.sameRegister(existing, name)) {
        this.currentValueFacts.delete(existing);
      }
    }
    for (const existing of this.kinds.keys()) {
      if (this.sameRegister(existing, name)) this.kinds.delete(existing);
    }
    for (const existing of this.varConstants.keys()) {
      if (this.sameRegister(existing, name)) this.varConstants.delete(existing);
    }
  }

  private valueFactForName(name: string): FlowValue | undefined {
    return this.currentValueFacts.get(name);
  }

  private setCurrentFacts(facts: TypeFacts): void {
    this.currentValueFacts = facts.valueFacts;
    this.currentMemoryFacts = facts.memoryFacts;
    this.kinds = facts.kinds;
    this.varConstants = facts.constantFacts;
  }

  private cloneFacts(facts: TypeFacts): TypeFacts {
    return {
      valueFacts: new Map(facts.valueFacts),
      memoryFacts: new Map(facts.memoryFacts),
      kinds: new Map(facts.kinds),
      constantFacts: new Map(facts.constantFacts),
    };
  }

  private factsFromFlow(flow: TypeFlowState): TypeFacts {
    return {
      valueFacts: flow.valueFacts,
      memoryFacts: flow.memoryFacts,
      kinds: flow.kinds,
      constantFacts: flow.constantFacts,
    };
  }

  private flowFromFacts(facts: TypeFacts): TypeFlowState {
    return {
      ...this.cloneFacts(facts),
      reachable: true,
      breakFacts: [],
      continueFacts: [],
    };
  }

  private unreachableFlow(facts: TypeFacts): TypeFlowState {
    return {
      ...this.cloneFacts(facts),
      reachable: false,
      breakFacts: [],
      continueFacts: [],
    };
  }

  private mergeFacts(states: readonly TypeFacts[]): TypeFacts {
    return {
      valueFacts: this.mergeValueFacts(
        states.map((state) => state.valueFacts),
      ),
      memoryFacts: this.mergeMemoryFacts(
        states.map((state) => state.memoryFacts),
      ),
      kinds: mergeKinds(states.map((state) => state.kinds)),
      constantFacts: this.mergeConstantFacts(
        states.map((state) => state.constantFacts),
      ),
    };
  }

  private mergeValueFacts(
    states: readonly Map<string, FlowValue>[],
  ): Map<string, FlowValue> {
    const names = new Set<string>();
    const inputs = states.map((state) => {
      const nulls: string[] = [];
      for (const [name, fact] of state) {
        names.add(name);
        if (fact === NULL_POINTER_FACT) nulls.push(name);
      }
      return { state, nulls };
    });
    const merged = new Map<string, FlowValue>();
    for (const name of names) {
      // Copies of a flow state share type objects. An unchanged value needs
      // no join, except for the boolean and conflict normalization below.
      const first = states[0].get(name);
      if (first !== undefined && states.every((s) => s.get(name) === first)) {
        if (
          first === NULL_POINTER_FACT ||
          (!this.isBooleanType(first) && !first?.conflictingPointerTypes)
        ) {
          merged.set(name, first);
          continue;
        }
      }
      const fallback = this.varTypes.get(name);
      const types = [];
      for (const { state, nulls } of inputs) {
        if (state.has(name)) {
          const type = state.get(name);
          if (type !== NULL_POINTER_FACT) types.push(type);
          continue;
        }
        // Null is preserved by every common width view of a register. Do not
        // forward concrete pointer types this way: reading w0 is not the same
        // typed value as reading x0.
        if (!nulls.some((alias) => this.zeroWriteDefinesRead(alias, name))) {
          types.push(fallback);
        }
      }
      const type = types.length ? this.mergeTypes(types) : NULL_POINTER_FACT;
      if (type) merged.set(name, type);
    }
    return merged;
  }

  private mergeMemoryFacts(
    states: readonly Map<FixedAddress, MemoryValue>[],
  ): Map<FixedAddress, MemoryValue> {
    if (states.length === 0) return new Map();
    const merged = new Map<FixedAddress, MemoryValue>();
    for (const [key, first] of states[0]) {
      if (!states.every((state) => state.has(key))) continue;
      const candidates = states.map((state) => state.get(key));
      const values = candidates.filter((type) => type !== NULL_POINTER_FACT);
      merged.set(
        key,
        values.length > 0 ? this.mergeTypes(values) : first,
      );
    }
    return merged;
  }

  private mergeConstantFacts(
    states: readonly Map<string, number>[],
  ): Map<string, number> {
    if (states.length === 0) return new Map();
    const merged = new Map<string, number>();
    const names = new Set<string>();
    for (const state of states) {
      for (const name of state.keys()) names.add(name);
    }
    for (const name of names) {
      const values = states.map((state) => {
        if (state.has(name)) return state.get(name);
        // Zero survives truncation/zero-extension between common register
        // views. Other constants need directional architecture semantics.
        for (const [otherName, value] of state) {
          if (
            value === 0 && this.zeroWriteDefinesRead(otherName, name)
          ) {
            return 0;
          }
        }
        return undefined;
      });
      const value = values[0];
      if (
        value !== undefined &&
        values.every((candidate) => candidate === value)
      ) {
        merged.set(name, value);
      }
    }
    return merged;
  }

  private factMapsEqual(
    left: ReadonlyMap<string, TypeFacts>,
    right: ReadonlyMap<string, TypeFacts>,
  ): boolean {
    if (left.size !== right.size) return false;
    for (const [label, facts] of left) {
      const other = right.get(label);
      if (!other || !this.factsEqual(facts, other)) return false;
    }
    return true;
  }

  private factsEqual(left: TypeFacts, right: TypeFacts): boolean {
    return this.valueMapsEqual(left.kinds, right.kinds) &&
      this.valueMapsEqual(left.valueFacts, right.valueFacts) &&
      this.valueMapsEqual(left.memoryFacts, right.memoryFacts) &&
      this.valueMapsEqual(left.constantFacts, right.constantFacts);
  }

  private valueMapsEqual<K>(
    left: ReadonlyMap<K, MemoryValue | number>,
    right: ReadonlyMap<K, MemoryValue | number>,
  ): boolean {
    if (left.size !== right.size) return false;
    for (const [key, value] of left) {
      if (!right.has(key)) return false;
      const other = right.get(key);
      if (value === other) continue;
      if (
        !value || !other || typeof value !== "object" ||
        typeof other !== "object"
      ) {
        return false;
      }
      if (
        value?.name !== other?.name || value?.size !== other?.size ||
        !!value?.isPointer !== !!other?.isPointer ||
        !!value?.conflictingPointerTypes !==
          !!other?.conflictingPointerTypes
      ) {
        return false;
      }
    }
    return true;
  }

  /** Track only a stable base plus a known byte displacement. */
  private memoryKey(expr: MemExpr): FixedAddress | undefined {
    if (expr.hardwareRegister) return;
    if (expr.expr instanceof ConstExpr && typeof expr.expr.value !== "string") {
      const offset = Number(expr.expr.value);
      return Number.isSafeInteger(offset)
        ? this.addresses.at(undefined, offset)
        : undefined;
    }
    const address = constantByteAddress(expr.expr);
    if (!address || !Number.isSafeInteger(address.offset)) return;
    const { base: { name }, offset } = address;
    if (this.arch.isFramePointer(name)) {
      return this.addresses.at(this.arch.canonicalRegister(name), offset);
    }
    if (/^(?:global|obj|reloc|section|str|sym)\b/i.test(name)) {
      return this.addresses.at(name, offset);
    }
    if (
      /^0x[0-9a-f]+$/i.test(name) && Number.isSafeInteger(Number(name) + offset)
    ) return this.addresses.at(undefined, Number(name) + offset);
    return;
  }

  private inferConstType(expr: ConstExpr): TypeInfo {
    const value = expr.value;
    if (typeof value === "string") {
      return this.pointerTo(new TypeInfo("char", 8));
    }
    if (typeof value === "number") return TypeInfo.integer(32);
    if (expr.integer) {
      return TypeInfo.integer(expr.integer.bits, expr.integer.signed);
    }
    return TypeInfo.integer(64, value <= 0x7fffffffffffffffn);
  }

  private constantValue(expr: AstNode | undefined): number | undefined {
    if (nullishKind(expr)) return;
    if (expr instanceof ConstExpr && typeof expr.value === "number") {
      return expr.value;
    }
    if (expr instanceof VarRefExpr) {
      const exact = this.varConstants.get(expr.name);
      if (exact !== undefined) return exact;
      for (const name of this.aliases(expr.name) ?? this.varConstants.keys()) {
        if (
          this.varConstants.get(name) === 0 &&
          this.zeroWriteDefinesRead(name, expr.name)
        ) return 0;
      }
      return undefined;
    }
    if (expr instanceof CastExpr) return this.constantValue(expr.expr);
    return undefined;
  }

  /** A zero is visible through narrower aliases and zero-extending writes. */
  private zeroWriteDefinesRead(written: string, read: string): boolean {
    if (written === read) return true;
    if (!this.sameRegister(written, read)) return false;
    const writtenBits = this.registerBitWidth(written);
    const readBits = this.registerBitWidth(read);
    return writtenBits >= readBits ||
      ArchModel.isZeroExtendingWrite(written, read, writtenBits, readBits);
  }

  private registerBitWidth(name: string): number {
    const configured = this.options.registerBitWidth?.(name);
    if (configured && configured > 0) return configured;
    return this.arch.registerBitWidth(name);
  }

  /**
   * Only fold conditions whose truth is intrinsic to the expression. A
   * variable that happens to be constant on loop entry may be redefined by
   * the body, so it cannot remove a loop edge safely.
   */
  private staticConditionTruth(expr: AstNode | undefined): boolean | undefined {
    if (expr === undefined) return true;
    if (nullishKind(expr)) return false;
    if (expr instanceof CastExpr) return this.staticConditionTruth(expr.expr);
    if (expr instanceof ConstExpr && typeof expr.value === "number") {
      return expr.value !== 0;
    }
    return undefined;
  }

  private markReturnsUnreachable(node: AstNode | undefined): void {
    const returns: ReturnNode[] = [];
    this.collectReturns(node, returns);
    for (const returned of returns) returned.flowUnreachable = true;
  }

  private inferReturnType(fn: FunctionNode): void {
    const returns: ReturnNode[] = [];
    this.collectReturns(fn.body, returns);
    const reachable = returns.filter((node) => !node.flowUnreachable);
    const meaningful = reachable.filter((node) => !node.synthetic);
    const candidates = meaningful.length > 0 ? meaningful : reachable;
    const sig = fn.signature;
    const refinable = !sig.returnTypeSource ||
      sig.returnTypeSource === "default";
    // A single machine body can implement both signed and unsigned entries.
    // Interpret each literal at the declared return boundary, never by address.
    if (
      !refinable && sig.returnType?.size &&
      (sig.returnType.signed !== undefined ||
        typeShape(sig.returnType)?.scalar?.category === "integer")
    ) {
      for (const ret of candidates) {
        ret.expr = convertIntegerLiteral(ret.expr, sig.returnType);
      }
    }
    const writeWidth = sig.returnRegisterWriteWidth;
    // A successful allocation or list lookup can reach a pointer slot
    // through an untyped call or an integer load. If another path returns
    // null through that same slot, preserve the concrete pointer type.
    const nullableSlots = new Map<string, TypeInfo>();
    if (refinable && writeWidth === this.pointerBits()) {
      for (const node of candidates) {
        if (
          !(node.expr instanceof VarRefExpr) || !this.isNullReturn(node) ||
          this.isRegister(node.expr.name)
        ) continue;
        const type = this.declarations.get(node.expr.name)?.typeInfo;
        if (
          type?.isPointer && !this.isVoidPointer(type) &&
          !type?.conflictingPointerTypes
        ) nullableSlots.set(node.expr.name, type);
      }
    }
    const ret = this.mergeTypes(
      candidates
        .filter((node) => node.typeInfo && !this.isNullReturn(node))
        .map((node) => {
          // A known nonzero constant remains an integer.
          if (
            node.flowZero === undefined && node.expr instanceof VarRefExpr &&
            this.isPlainInteger(node.typeInfo) &&
            !this.isBooleanType(node.typeInfo)
          ) {
            return nullableSlots.get(node.expr.name) ?? node.typeInfo;
          }
          return node.typeInfo;
        }),
    );
    if (ret) {
      // Only a display default may be refined from return statements.
      // A returned value that reads an over-typed 64-bit stack slot inflates a
      // plain-int result to `int64_t`. The width the function actually writes
      // to the result register is authoritative: when it only writes the
      // 32-bit view, keep the narrower integer instead of widening.
      const capped =
        refinable && typeof writeWidth === "number" && writeWidth > 0 &&
          this.isPlainInteger(ret) && this.typeSize(ret) > writeWidth
          ? TypeInfo.integer(writeWidth)
          : ret;
      fn.typeInfo = capped;
      if (refinable) {
        sig.returnType = capped;
      }
    }
  }

  /** Conservative, order-independent join for return/conditional values. */
  private joinTypes(
    left: TypeInfo | undefined,
    right: TypeInfo | undefined,
  ): TypeInfo | undefined {
    return this.mergeTypes([left, right]);
  }

  private mergeTypes(
    types: readonly (TypeInfo | undefined)[],
    semanticResolver = this.options.joinSemanticTypes,
  ): TypeInfo | undefined {
    let firstPointer: TypeInfo | undefined;
    let concretePointers: Map<string, TypeInfo> | undefined;
    let bestScalar: TypeInfo | undefined;
    let bestSize = 0;
    let allBoolean = true;
    for (const type of types) {
      if (type == null) continue;
      if (type?.conflictingPointerTypes) return this.conflictingPointer();
      if (type.isPointer) {
        if (bestScalar !== undefined) return this.conflictingPointer();
        firstPointer ??= type;
        if (this.isVoidPointer(type)) continue;
        (concretePointers ??= new Map()).set(type.name, type);
        continue;
      }
      if (firstPointer !== undefined) return this.conflictingPointer();
      allBoolean &&= this.isBooleanType(type);
      const size = this.typeSize(type);
      if (
        bestScalar === undefined || size > bestSize ||
        size === bestSize && type.name !== bestScalar.name &&
          String(type.name || "").localeCompare(String(bestScalar.name || "")) <
            0
      ) {
        bestScalar = type;
        bestSize = size;
      }
    }
    if (!concretePointers) {
      return firstPointer ??
        (bestScalar !== undefined && allBoolean
          ? TypeInfo.boolean()
          : bestScalar);
    }
    if (concretePointers.size === 1) {
      return concretePointers.values().next().value;
    }
    return semanticResolver?.(Array.from(concretePointers.values())) ??
      this.conflictingPointer();
  }

  private isNullReturn(node: ReturnNode): boolean {
    return node.flowNull === true ||
      (!this.options.javascript && node.flowZero === true) ||
      (!!node.expr && this.isNullExpression(node.expr));
  }

  private isNullExpression(expr: AstNode | undefined): boolean {
    if (nullishKind(expr) === "null") return true;
    if (this.options.javascript || !(expr instanceof ConstExpr)) return false;
    const value: unknown = expr.value;
    return (typeof value === "number" && value === 0) ||
      (typeof value === "bigint" && value === 0n);
  }

  private collectVarDecls(node: AstNode): VariableDeclNode[] {
    const out: VariableDeclNode[] = [];
    walkAst(node, (child) => {
      if (child instanceof VariableDeclNode) out.push(child);
    });
    return out;
  }

  private countFlowNodes(node: AstNode | undefined): number {
    return countAst(node, (child) => !isExpressionNode(child));
  }

  private collectReturns(node: AstNode | undefined, out: ReturnNode[]): void {
    walkAst(node, (child) => {
      if (child instanceof ReturnNode) out.push(child);
    });
  }
}
