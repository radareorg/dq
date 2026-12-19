// src/codegen/SwiftCodeGenerator.ts
// Swift backend: renders the high-level AST as Swift-flavored pseudocode.
// Local transfers use loops, switches and labeled do blocks. Residual
// unstructured jumps stay visible as explicit branch intrinsics.

import { CodeGenerator, renderCallCallee } from "./codegen.ts";
import {
  AbiProjectionExpr,
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  CompositeExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  type SwiftCasePattern,
  type SwiftPatternField,
  SwitchCase,
  SwitchNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { FunctionType } from "../ir/IRTypes.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import {
  lowerObjectiveCMessageToSwift,
  type SwiftMemberCall,
} from "../semantics/SwiftInterop.ts";
import { swiftSourceType } from "../semantics/SwiftTypes.ts";
import { swiftSymbolInfo } from "../semantics/SwiftDemangler.ts";
import {
  swiftMetadataAccessorType,
  swiftMetadataCacheType,
  swiftValueWitnessField,
} from "../semantics/SwiftRuntime.ts";
import { statementTerminates, walkAst } from "../ast/AstTraversal.ts";
import {
  functionAttributeNotes,
  variadicParameterName,
} from "./FunctionAttributes.ts";
import {
  humanizeSymbolName,
  isRegisterCallTarget,
} from "../utils/SymbolName.ts";

export class SwiftCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  /** Label continues must target inside a lowered for-loop body. */
  private continueLabel: string | undefined;
  /** True while rendering a function whose return type is Bool. */
  private returnIsBool = false;
  /** Variables holding type metadata (from `T.metadataAccessor`). */
  private metadataVars = new Map<string, string>();
  /** Variables holding a value witness table: name -> described type. */
  private witnessVars = new Map<string, string>();
  private witnessFunctions = new Map<string, string>();
  /** True while rendering a `Bool?` function: 0/1/2 are false/true/nil. */
  private returnIsOptionalBool = false;

  /** When true (default), clean demangled Swift symbol names. */
  constructor(
    private humanizeSymbols = true,
    readonly recompile = false,
    private mangledName?: (address: number) => string | undefined,
  ) {}

  private module?: string;

  /** A module qualifies a symbol in the binary but is not part of the
   * declaration or of a call to another free function in the same file. */
  private freeFunction(addr: number | undefined) {
    if (!this.recompile || addr === undefined) return;
    const info = swiftSymbolInfo(this.mangledName?.(addr));
    if (
      info?.kind === "function" && !info.owner && info.path.length === 2 &&
      !info.wrappers.some((w) =>
        w === "AsyncAwaitResumePartialFunction" ||
        w === "AsyncSuspendResumePartialFunction"
      ) &&
      /^[a-zA-Z_]\w*$/.test(info.path[1])
    ) return info;
  }

  generatePreamble(): string {
    return "import Foundation";
  }

  private symbolName(name: string): string {
    return this.humanizeSymbols ? humanizeSymbolName(name) : name;
  }

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    this.metadataVars.clear();
    this.witnessVars.clear();
    this.witnessFunctions.clear();
    const free = this.freeFunction(fn.addrRange[0]);
    this.module = free?.path[0];
    const ret = fn.attributes.noreturn || fn.summary?.doesNotReturn
      ? "Never"
      : swiftSourceType(sig.returnType.name);
    const entry = this.recompile && fn.name === "main" &&
      !fn.receiver && !sig.memberOf &&
      ["Int32", "Void", "Never"].includes(ret) &&
      (!sig.parameters.length ||
        sig.parameters.length === 2 && sig.parameters[0].name === "argc" &&
          swiftSourceType(sig.parameters[0].type.name) === "Int32" &&
          sig.parameters[1].name === "argv" &&
          sig.parameters[1].type.name === "char **");
    const params = sig.parameters.filter((p) =>
      !fn.receiver || p.storage !== fn.receiver.storage
    )
      .map((p) =>
        entry && p.name === "argv"
          ? "_ argv: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>"
          : p.name === "..."
          ? `_ ${variadicParameterName(fn)}: CVarArg...`
          : `${p.label === p.name ? "" : `${p.label ?? "_"} `}${p.name}: ${
            swiftSourceType(p.type.name)
          }`
      )
      .join(", ");
    this.returnIsBool = ret === "Bool";
    this.returnIsOptionalBool = ret === "Bool?";
    const retSuffix = ret === "Void" ? "" : ` -> ${ret}`;
    const throwing = typeof sig.swiftThrows === "string"
      ? " throws(" + sig.swiftThrows + ")"
      : sig.swiftThrows
      ? " throws"
      : "";
    const name = free?.path[1] ?? this.symbolName(fn.name);
    // A demangled member keeps its owner as an extension even without an
    // instance receiver (static methods, struct methods with exploded self).
    let owner = fn.swiftFailableInitializer ?? fn.swiftSuperInitializer ??
      fn.receiver?.owner ??
      (sig.memberOf && name.startsWith(sig.memberOf + ".")
        ? sig.memberOf
        : undefined);
    const member = !owner
      ? name
      : name.startsWith(owner + ".")
      ? name.slice(owner.length + 1)
      : name.split(".").at(-1)!;
    if (this.recompile && owner && !free) {
      const method = swiftSymbolInfo(this.mangledName?.(fn.addrRange[0]));
      if (
        method?.owner === owner && method.kind === "function" &&
        method.path.length === 3 && !method.wrappers.length
      ) {
        this.module = method.path[0];
        owner = method.path[1];
      }
    }
    const notes = functionAttributeNotes(fn, [
      "noreturn",
      "static",
      "variadic",
      ...(fn.receiver ? ["method"] : []),
      ...(!fn.attributes.naked && !fn.attributes.interrupt ? ["inline"] : []),
    ]);
    let out = notes ? `// ${notes}\n` : "";
    for (const slot of fn.swiftVTableSlots?.slice(0, 8) ?? []) {
      out += "// Vtable " + slot.replace(/[\r\n]/g, " ") + "\n";
    }
    if (fn.swiftWitnesses?.length) {
      if (fn.swiftWitnesses.length > 1) {
        out += "// Shared entry point for " + fn.swiftWitnesses.length +
          " protocol witnesses\n";
      }
      for (const witness of fn.swiftWitnesses.slice(0, 8)) {
        out += "// Witness for " + witness.replace(/[\r\n]/g, " ") + "\n";
      }
    }
    if (fn.symbolAliases?.length) {
      out += "// Shared entry point for " + fn.symbolAliases.length +
        " symbols\n";
      for (const alias of fn.symbolAliases.slice(0, 8)) {
        out += "// " + alias.replace(/[\r\n]/g, " ") + "\n";
      }
    }
    if (
      fn.attributes.inline && !fn.attributes.naked && !fn.attributes.interrupt
    ) out += "@inline(__always)\n";
    const generics = sig.swiftTypeParameters?.length
      ? "<" + sig.swiftTypeParameters.join(", ") + ">"
      : "";
    if (fn.swiftFailableInitializer) {
      out += `init?(${params}) {\n`;
    } else if (fn.swiftSuperInitializer) {
      out += `init(${params}) {\n`;
    } else if (fn.swiftProperty) {
      out += `var ${fn.swiftProperty}: ${ret} {\n`;
    } else {
      out += `${fn.attributes.static && !fn.receiver ? "private " : ""}${
        sig.isStaticMember ? "static " : ""
      }func ${member}${generics}(${params})${
        fn.isAsync ? " async" : ""
      }${throwing}${retSuffix} {\n`;
    }
    out += this.generateBlock(fn.body, 1);
    out += `}\n`;
    if (entry) {
      const call = sig.parameters.length
        ? "main(CommandLine.argc, CommandLine.unsafeArgv)"
        : "main()";
      if (ret === "Int32") out += `\nexit(${call})\n`;
      else out += `\n${call}\n`;
    }
    return owner
      ? `extension ${owner} {\n${
        out.trimEnd().split("\n").map((
          line,
        ) => "    " + line).join("\n")
      }\n}\n`
      : out;
  }

  private forgetRuntimeValue(name: string): void {
    this.metadataVars.delete(name);
    this.witnessVars.delete(name);
    this.witnessFunctions.delete(name);
  }

  private writtenName(node: AstNode): string | undefined {
    if (node instanceof VariableDeclNode) return node.name;
    if (node instanceof AssignmentNode && node.target instanceof VarRefExpr) {
      return node.target.name;
    }
  }

  // Read the RHS in the incoming environment, including r = *(r + offset).
  // Only install the new definition once this statement has been rendered.
  private defineRuntimeValue(stmt: AstNode, name: string): void {
    const value =
      (stmt instanceof VariableDeclNode
        ? stmt.initializer
        : (stmt as AssignmentNode).value) as ExprNode | undefined;
    const metadata = value && this.metadataOf(value);
    const witness = value && this.witnessTableOf(value);
    const address = value && this.derefAddress(value);
    let fn = value instanceof VarRefExpr
      ? this.witnessFunctions.get(value.name)
      : undefined;
    if (address && address[1] >= 0 && (address[1] < 64 || address[1] >= 88)) {
      const type = this.witnessTableOf(address[0]);
      const field = swiftValueWitnessField(address[1]);
      if (type && field) fn = `valueWitnesses(${type}.self).${field}`;
    }
    this.forgetRuntimeValue(name);
    if (metadata) this.metadataVars.set(name, metadata);
    if (witness) this.witnessVars.set(name, witness);
    if (fn) this.witnessFunctions.set(name, fn);
  }

  /** Type whose metadata `expr` evaluates to. */
  private metadataOf(expr: ExprNode): string | undefined {
    if (expr.kind === AstKind.Call) {
      const call = expr as CallExpr;
      return call.callee ? undefined : this.metadataCallType(call);
    }
    if (expr.kind === AstKind.VarRef) {
      return this.metadataVars.get((expr as VarRefExpr).name);
    }
    return undefined;
  }

  /** Type returned by a metadata accessor or mangled-name instantiation. */
  private metadataCallType(call: CallExpr): string | undefined {
    const accessor = swiftMetadataAccessorType(call.func);
    if (accessor) return accessor;
    if (!/instantiateConcreteTypeFromMangledName/.test(call.func)) {
      return undefined;
    }
    let cache = call.args[0];
    if (
      cache?.kind === AstKind.Unary && String((cache as UnaryExpr).op) === "&"
    ) cache = (cache as UnaryExpr).operand as ExprNode;
    return cache?.kind === AstKind.VarRef
      ? swiftMetadataCacheType((cache as VarRefExpr).name)
      : undefined;
  }

  /** `*(metadata - 8)` is the value witness table of the metadata's type. */
  private witnessTableOf(expr: ExprNode): string | undefined {
    if (expr.kind === AstKind.VarRef) {
      return this.witnessVars.get((expr as VarRefExpr).name);
    }
    const address = this.derefAddress(expr);
    if (!address) return undefined;
    const [base, offset] = address;
    return offset === -8 ? this.metadataOf(base) : undefined;
  }

  /** `(base + offset)` of a dereference, or undefined. */
  private derefAddress(expr: ExprNode): [ExprNode, number] | undefined {
    let inner: ExprNode | undefined;
    if (expr.kind === AstKind.Deref) inner = (expr as MemExpr).expr;
    else if (
      expr.kind === AstKind.Unary && String((expr as UnaryExpr).op) === "*"
    ) inner = (expr as UnaryExpr).operand as ExprNode;
    if (!inner) return undefined;
    if (inner.kind !== AstKind.Binary) return [inner, 0];
    const b = inner as BinaryExpr;
    const sign = String(b.op) === "+" ? 1 : String(b.op) === "-" ? -1 : 0;
    if (!sign || b.right.kind !== AstKind.Const) return undefined;
    const value = Number((b.right as ConstExpr).value);
    return Number.isSafeInteger(value)
      ? [b.left as ExprNode, sign * value]
      : undefined;
  }

  /** Swift spelling of a metadata or value-witness load, if it is one. */
  private runtimeLoad(expr: ExprNode): string | undefined {
    const address = this.derefAddress(expr);
    if (!address) return undefined;
    const [base, offset] = address;
    const type = offset === -8 ? this.metadataOf(base) : undefined;
    if (type) return `valueWitnesses(${type}.self)`;
    if (base.kind === AstKind.VarRef) {
      const name = (base as VarRefExpr).name;
      const field = this.witnessVars.has(name)
        ? swiftValueWitnessField(offset)
        : undefined;
      if (field) return `${name}.${field}`;
    }
    return undefined;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    const outer = [this.metadataVars, this.witnessVars, this.witnessFunctions];
    this.metadataVars = new Map(this.metadataVars);
    this.witnessVars = new Map(this.witnessVars);
    this.witnessFunctions = new Map(this.witnessFunctions);
    let out = "";
    for (const stmt of block.statements) {
      if (
        stmt instanceof IfNode || stmt instanceof LoopNode ||
        stmt instanceof SwitchNode || stmt instanceof TryNode ||
        stmt instanceof BlockNode
      ) {
        const writes = new Set<string>();
        walkAst(stmt, (n) => {
          const name = this.writtenName(n);
          if (name) writes.add(name);
        });
        // Back edges can reach the first read, and a join can see either arm.
        if (stmt instanceof LoopNode) {
          for (const name of writes) this.forgetRuntimeValue(name);
        }
        out += this.generateStatement(stmt, indentLevel) + "\n";
        for (const name of writes) this.forgetRuntimeValue(name);
      } else {
        out += this.generateStatement(stmt, indentLevel) + "\n";
        const name = this.writtenName(stmt);
        if (name) this.defineRuntimeValue(stmt, name);
        if (stmt instanceof LabelNode || stmt instanceof GotoNode) {
          this.metadataVars.clear();
          this.witnessVars.clear();
          this.witnessFunctions.clear();
        }
      }
    }
    [this.metadataVars, this.witnessVars, this.witnessFunctions] = outer;
    return out;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.Block: {
        const block = node as BlockNode;
        const label = block.breakLabel ? block.breakLabel + ": " : "";
        return `${pad}${label}do {\n${
          this.generateBlock(block, indentLevel + 1)
        }${pad}}`;
      }
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const type = swiftSourceType(n.typeDesc?.name);
        const init = n.initializer
          ? ` = ${
            this.loadedValue(n.initializer as ExprNode, n.typeDesc?.name)
          }`
          : "";
        return `${pad}${n.immutable ? "let" : "var"} ${n.name}: ${type}${init}`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        // A Bool-returning function's `return 0/1` reads as false/true.
        if (this.returnIsBool && n.expr && n.expr.kind === AstKind.Const) {
          const v = (n.expr as ConstExpr).value;
          if (v === 0 || v === 1) return `${pad}return ${v === 1}`;
        }
        // A logical shift of the high bit returns 0 or 1. Swift's UInt64(x)
        // traps on negative Int, so spell the signed test directly.
        if (
          this.recompile && this.returnIsBool && n.expr instanceof BinaryExpr &&
          n.expr.op === ">>" && n.expr.left instanceof CastExpr &&
          n.expr.right instanceof ConstExpr &&
          Number(n.expr.right.value) === 63 &&
          swiftSourceType(n.expr.left.toType.name) === "UInt64" &&
          /^(Int|Int64)$/.test(n.expr.left.expr.typeInfo?.name ?? "")
        ) {
          return `${pad}return ${
            this.generateExpression(n.expr.left.expr)
          } < 0`;
        }
        // Optional<Bool> uses the byte's spare value 2 for nil.
        if (
          this.returnIsOptionalBool && n.expr && n.expr.kind === AstKind.Const
        ) {
          const v = Number((n.expr as ConstExpr).value);
          if (v === 0 || v === 1) return `${pad}return ${v === 1}`;
          if (v === 2) return `${pad}return nil`;
        }
        const expr = n.expr
          ? " " + this.generateExpression(n.expr as ExprNode)
          : "";
        return `${pad}return${expr}`;
      }
      case AstKind.Break: {
        const label = (node as BreakNode).loopLabel;
        return label ? `${pad}break ${label}` : `${pad}break`;
      }
      case AstKind.Continue:
        // Inside a lowered for-loop body, continue must still run the
        // iteration statements: exit the labeled do block instead.
        return this.continueLabel
          ? `${pad}break ${this.continueLabel}`
          : `${pad}continue`;
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${pad}__reflow_label(${JSON.stringify(n.name)})`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        return `${pad}__reflow_branch(to: ${JSON.stringify(n.label)})`;
      }
      case AstKind.ExprStmt: {
        const expr = (node as any).expr as ExprNode;
        return `${pad}${this.generateExpression(expr)}`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        return `${pad}${this.generateExpression(n.target as ExprNode)} = ${
          this.loadedValue(n.value as ExprNode, n.target.typeInfo?.name)
        }`;
      }
      case AstKind.Try: {
        const n = node as TryNode;
        const block = (b: BlockNode) =>
          "{\n" + this.generateBlock(b, indentLevel + 1) + pad + "}";
        const cleanup = n.finallyBlock
          ? pad + "defer " + block(n.finallyBlock) + "\n"
          : "";
        if (!n.catchBlock) {
          return cleanup +
            this.generateBlock(n.tryBlock, indentLevel).trimEnd();
        }
        return cleanup + pad + "do " + block(n.tryBlock) + " catch " +
          block(n.catchBlock);
      }
      case AstKind.If: {
        const n = node as IfNode;
        const expr = n.condition as ExprNode;
        const condition = n.swiftPattern
          ? `case ${this.pattern(n.swiftPattern)} = ${
            this.generateExpression(expr)
          }`
          : this.condition(expr);
        let str = `${pad}if ${condition} {\n${
          this.generateBlock(n.thenBlock, indentLevel + 1)
        }${pad}}`;
        if (n.elseBlock) {
          str += ` else {\n${
            this.generateBlock(n.elseBlock, indentLevel + 1)
          }${pad}}`;
        }
        return str;
      }
      case AstKind.Loop:
        return this.generateLoop(node as LoopNode, indentLevel);
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      default:
        return `${pad}// [unsupported statement: ${AstKind[node.kind]}]`;
    }
  }

  private generateLoop(n: LoopNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    const prefix = n.loopLabel ? pad + n.loopLabel + ": " : pad;
    const outerLabel = this.continueLabel;
    this.continueLabel = undefined;
    try {
      switch (n.loopType) {
        case LoopType.DoWhile:
          return `${prefix}repeat {\n${
            this.generateBlock(n.body, indentLevel + 1)
          }${pad}} while ${this.condition(n.condition as ExprNode)}`;
        case LoopType.While:
          return `${prefix}while ${
            this.condition(n.condition as ExprNode)
          } {\n${this.generateBlock(n.body, indentLevel + 1)}${pad}}`;
        case LoopType.For:
          return this.generateForLoop(n, indentLevel);
        case LoopType.ForIn:
          return `${pad}for ${
            this.generateExpression(n.iterationVariable as ExprNode)
          } in ${this.generateExpression(n.iterable as ExprNode)} {\n${
            this.generateBlock(n.body, indentLevel + 1)
          }${pad}}`;
      }
      return `${pad}// [unsupported loop]`;
    } finally {
      this.continueLabel = outerLabel;
    }
  }

  /**
   * Swift has no C-style for: hoist the initializer and run the
   * iteration sequence at the end of a while body. When the body
   * continues, a plain `continue` would SKIP the iteration statements,
   * so the body wraps in a labeled do block and continues become
   * `break iteration`.
   */
  private generateForLoop(n: LoopNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    const iters = this.iterStatements(n.iter);
    const parts: string[] = [];
    if (n.init) parts.push(this.generateStatement(n.init, indentLevel));
    const cond = n.condition ? this.condition(n.condition as ExprNode) : "true";

    const needsLabel = iters.length > 0 && this.containsContinue(n.body);
    let body: string;
    let bodyLevel = indentLevel + 1;
    if (needsLabel) {
      this.continueLabel = "iteration";
      const innerPad = " ".repeat(bodyLevel * this.indentSize);
      body = `${innerPad}iteration: do {\n${
        this.generateBlock(n.body, bodyLevel + 1)
      }${innerPad}}\n`;
      this.continueLabel = undefined;
    } else {
      body = this.generateBlock(n.body, bodyLevel);
    }
    for (const iter of iters) {
      body += this.generateStatement(iter, bodyLevel) + "\n";
    }
    parts.push(`${pad}while ${cond} {\n${body}${pad}}`);
    return parts.join("\n");
  }

  /** Continue statements belonging to THIS loop (not nested ones). */
  private containsContinue(node: AstNode): boolean {
    if (node.kind === AstKind.Continue) return true;
    if (node.kind === AstKind.Loop) return false;
    for (const value of Object.values(node as any)) {
      if (Array.isArray(value)) {
        if (
          value.some((v) => v?.kind !== undefined && this.containsContinue(v))
        ) {
          return true;
        }
      } else if (
        value && typeof value === "object" && (value as any).kind !== undefined
      ) {
        if (this.containsContinue(value as AstNode)) return true;
      }
    }
    return false;
  }

  private iterStatements(iter: AstNode | undefined): AstNode[] {
    if (!iter) return [];
    if (iter.kind === AstKind.Block) return (iter as BlockNode).statements;
    return [iter];
  }

  private pattern(pattern: SwiftCasePattern): string {
    let binds = false;
    function render(p: SwiftPatternField["value"]): string {
      if (typeof p === "string") {
        if (p !== "_") binds = true;
        return p;
      }
      const name = "tuple" in p ? "" : "." + p.name;
      const fields = "tuple" in p ? p.tuple : p.fields;
      if (!fields.length) return name;
      return name + "(" +
        fields.map(({ label, value }) =>
          (label ? label + ": " : "") + render(value)
        ).join(", ") + ")";
    }
    const text = render(pattern);
    return binds ? "let " + text : text;
  }

  private generateSwitch(n: SwitchNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    let str = `${pad}switch ${this.generateExpression(n.expr as ExprNode)} {\n`;
    let sawDefault = false;
    for (let i = 0; i < n.cases.length; i++) {
      let c = n.cases[i];
      const labels = [c.label];
      // Only stack proven aliases. An edge from a different entry can
      // carry work of its own and still needs an explicit fallthrough.
      while (
        c.swiftString === undefined &&
        n.cases[i + 1]?.swiftString === undefined &&
        !c.swiftPattern && !c.whereCondition &&
        !n.cases[i + 1]?.swiftPattern && !n.cases[i + 1]?.whereCondition &&
        c.entryAddr !== undefined && !c.body.statements.length &&
        c.label !== "default" && n.cases[i + 1]?.entryAddr === c.entryAddr &&
        n.cases[i + 1].label !== "default"
      ) {
        c = n.cases[++i];
        labels.push(c.label);
      }
      sawDefault = sawDefault || c.label === "default";
      str += this.generateCase(c, labels, indentLevel);
    }
    if (!sawDefault && !n.exhaustive) {
      // Swift switches must be exhaustive.
      str += `${pad}default:\n${
        " ".repeat((indentLevel + 1) * this.indentSize)
      }break\n`;
    }
    str += `${pad}}`;
    return str;
  }

  private generateCase(
    c: SwitchCase,
    labels: (number | string)[],
    indentLevel: number,
  ): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    const label = c.swiftString !== undefined
      ? "case " + swiftStringLiteral(c.swiftString)
      : c.swiftPattern
      ? "case " + this.pattern(c.swiftPattern)
      : c.label === "default"
      ? "default"
      : "case " +
        labels.map((l) => l + this.printableCharComment(l)).join(", ");
    const guard = c.whereCondition
      ? " where " + this.condition(c.whereCondition)
      : "";
    let out = `${pad}${label}${guard}:\n`;

    // A trailing break is implicit in Swift; a case that does NOT end in
    // a terminator falls through in C and needs an explicit keyword.
    const stmts = [...c.body.statements];
    const last = stmts[stmts.length - 1];
    const endsInBreak = last?.kind === AstKind.Break;
    if (endsInBreak && !(last as BreakNode).loopLabel) stmts.pop();
    for (const stmt of stmts) {
      out += this.generateStatement(stmt, indentLevel + 1) + "\n";
    }
    const terminated = endsInBreak || statementTerminates(last) ||
      last?.kind === AstKind.Continue;
    const inner = " ".repeat((indentLevel + 1) * this.indentSize);
    if (!terminated) {
      out += `${inner}fallthrough\n`;
    } else if (stmts.length === 0) {
      // Swift cases cannot be empty.
      out += `${inner}break\n`;
    }
    return out;
  }

  /** ` // 'A'` when a case value is a printable ASCII character. */
  private printableCharComment(label: number | string): string {
    const value = Number(label);
    if (!Number.isInteger(value) || value < 0x20 || value > 0x7e) return "";
    const ch = String.fromCharCode(value);
    return ` /* '${ch === "'" ? "\\'" : ch}' */`;
  }

  /** Conditions must be Bool in Swift; scalars compare against zero. */
  private condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    return isBooleanShaped(expr) ||
        /^(Bool|bool)$/.test(expr.typeInfo?.name ?? "")
      ? text
      : `(${text} != 0)`;
  }

  /** An integer pointer may cover both raw words and floating fields.
   * Reinterpret a read only when a consumer proves the matching FP width. */
  private loadedValue(node: ExprNode, expected?: string): string {
    const value = this.generateExpression(node);
    if (expected !== "double" && expected !== "float") return value;
    const base = node instanceof ArrayAccessExpr
      ? node.array
      : node instanceof MemExpr
      ? node.expr
      : undefined;
    const type = base?.typeInfo;
    const bits = expected === "double" ? 64 : 32;
    if (
      !type?.isPointer || type.underlyingType?.name !== `uint${bits}_t` ||
      node.typeInfo?.size !== bits
    ) return value;
    return `${swiftSourceType(expected)}(bitPattern: ${value})`;
  }

  public generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Composite: {
        const n = node as CompositeExpr;
        const fields = n.fields.map((f) =>
          (f.name ? f.name + ": " : "") + this.generateExpression(f.value)
        );
        if (
          n.typeInfo.isArray && !n.rawWords && n.fields.every((f) => !f.name)
        ) {
          return `[${fields.join(", ")}]`;
        }
        if (n.typeInfo.name.startsWith("(")) return `(${fields.join(", ")})`;
        return `${n.typeInfo?.name ?? ""}(${fields.join(", ")})`;
      }
      case AstKind.AbiProjection: {
        const n = node as AbiProjectionExpr;
        const value = this.generateExpression(n.value);
        if (n.representation === "optionalPayload") return value + "!";
        if (n.representation === "optional") {
          return n.word === 1 ? `(${value} == nil ? 1 : 0)` : `(${value} ?? 0)`;
        }
        return n.toString();
      }
      case AstKind.Const: {
        const n = node as ConstExpr;
        // A boolean-typed 0/1 reads as false/true.
        const tn = (n.typeInfo as any)?.name;
        if ((tn === "double" || tn === "Double") && Object.is(n.value, -0)) {
          return "-0.0";
        }
        if (
          (tn === "bool" || tn === "Bool") && (n.value === 0 || n.value === 1)
        ) {
          return `${n.value === 1}`;
        }
        if (typeof n.value === "string") return swiftStringLiteral(n.value);
        // A decoded small-string half: the numeric value is noise, show the
        // reconstructed literal directly.
        const ascii = (n as any).asciiComment;
        if (typeof ascii === "string") {
          return swiftStringLiteral(ascii);
        }
        const flt = (n as any).floatComment;
        if (typeof flt === "string") {
          return `${n.value} /* ${flt} */`;
        }
        return `${n.value}`;
      }
      case AstKind.EnumConst:
        return node.toString();
      case AstKind.VarRef: {
        const name = (node as VarRefExpr).name;
        // A flag-prefixed symbol used as a value (e.g. a type-metadata global)
        // gets the same demangling cleanup as call targets.
        return /^(?:sym|reloc|imp|loc|obj)\./.test(name)
          ? this.symbolName(name)
          : name;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `${this.generateExpression(n.object)}.${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        const runtime = this.runtimeLoad(n);
        if (runtime) return runtime;
        const inner = this.generateExpression(n.operand as ExprNode);
        if (String(n.op) === "*") return `(${inner}).pointee`;
        return `(${n.op}${inner})`;
      }
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        if (
          (n.op === "!=" || n.op === "==") && n.right instanceof ConstExpr &&
          n.right.value === 0 &&
          /^(?:bool|Bool)$/.test(n.left.typeInfo?.name ?? "")
        ) {
          return (n.op === "==" ? "!" : "") + this.generateExpression(n.left);
        }
        const type = n.floatCompareBits === 64
          ? "double"
          : n.floatCompareBits === 32
          ? "float"
          : undefined;
        const op = !n.floating &&
            (n.wrapsInteger ||
              this.recompile && n.integer?.overflow === "wrap") &&
            ["+", "-", "*"].includes(n.op)
          ? "&" + n.op
          : n.op;
        return `(${this.loadedValue(n.left, type)} ${op} ${
          this.loadedValue(n.right, type)
        })`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        if (
          n.callKind === "pure-intrinsic" && n.func === "__overflow" &&
          n.args[0] instanceof BinaryExpr && ["+", "-"].includes(n.args[0].op)
        ) {
          const value = n.args[0];
          const method = value.op === "+" ? "adding" : "subtracting";
          return `${
            this.generateExpression(value.left)
          }.${method}ReportingOverflow(${
            this.generateExpression(value.right)
          }).overflow`;
        }
        if (
          n.callKind === "system-effect" && n.func === "__reflow_control_trap"
        ) {
          const code = n.args.length
            ? " " + this.generateExpression(n.args[0])
            : "";
          return `fatalError("trap${code}")`;
        }
        if (n.callee) {
          const args = n.args.map((arg) => this.generateExpression(arg)).join(
            ", ",
          );
          return `${
            renderCallCallee(n.callee, (callee) =>
              this.generateExpression(callee))
          }(${args})`;
        }
        const memberCall = lowerObjectiveCMessageToSwift(n);
        if (memberCall) return this.generateMemberCall(memberCall);
        const free = this.freeFunction(n.targetAddr);
        const local = free && free.path[0] === this.module &&
            free.params.length === n.args.length
          ? free
          : undefined;
        const labels = n.argumentLabels ?? local?.labels;
        const args = n.args.map((a, i) => {
          const label = labels?.[i];
          return (label && label !== "_" ? label + ": " : "") +
            this.generateExpression(a);
        }).join(", ");
        if (n.callKind === "swift-instance" && n.receiver) {
          return `${this.generateExpression(n.receiver)}.${n.func}(${args})`;
        }
        if (n.swiftError) {
          return `${n.swiftError.mode} ${n.func}(${args})`;
        }
        if (local) return `${local.path[1]}(${args})`;
        // A register call target is an indirect dispatch through a loaded
        // function pointer; mark it as a call through the pointer.
        if (isRegisterCallTarget(n.func)) {
          const witness = this.witnessFunctions.get(n.func);
          return witness ? `${witness}(${args})` : `(*${n.func})(${args})`;
        }
        // Metadata accessors take a request and return `T.self`.
        const metadata = this.metadataCallType(n);
        if (metadata) return `${metadata}.self`;
        if (n.branchTargets?.length) {
          const targets = n.branchTargets.map((target) =>
            JSON.stringify(labelNameForAddr(target))
          );
          return `${n.func}(${args}, targets: [${targets.join(", ")}])`;
        }
        if (
          n.callKind === "unknown-value" || n.callKind === "opaque-effect" ||
          n.callKind === "system-effect"
        ) return `${n.func}(${args})`;
        return `${this.symbolName(n.func)}(${args})`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        const inner = this.generateExpression(n.expr as ExprNode);
        const type = swiftSourceType(n.toType?.name);
        if (n.registerTruncation && /^U?Int(8|16|32|64)$/.test(type)) {
          if (
            n.expr instanceof CastExpr && n.expr.toType.name === n.toType.name
          ) return inner;
          if (
            !(n.expr instanceof ConstExpr && Number(n.expr.value) >= 0 &&
              Number(n.expr.value) <
                2 **
                  (Number(type.match(/\d+/)![0]) -
                    (type.startsWith("U") ? 0 : 1)))
          ) return `${type}(truncatingIfNeeded: ${inner})`;
        }
        return type === "Void" || !type ? inner : `${type}(${inner})`;
      }
      case AstKind.Deref: {
        const runtime = this.runtimeLoad(node);
        if (runtime) return runtime;
        const obj = (node as any).expr as ExprNode;
        return `(${this.generateExpression(obj)}).pointee`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(${this.condition(n.condition)} ? ${
          this.generateExpression(n.whenTrue)
        } : ${this.generateExpression(n.whenFalse)})`;
      }
      default:
        return node.toString();
    }
  }

  private generateMemberCall(call: SwiftMemberCall): string {
    const receiver = call.receiver.kind === "expression"
      ? this.generateExpression(call.receiver.value)
      : call.receiver.kind === "super"
      ? "super"
      : call.receiver.name;
    const args = call.arguments.map((argument) => {
      const value = this.generateExpression(argument.value);
      return argument.label ? `${argument.label}: ${value}` : value;
    });
    return `${receiver}.${call.member}(${args.join(", ")})`;
  }
}

/** Quote source text without turning literal backslashes into interpolation. */
function swiftStringLiteral(value: string): string {
  let literal = '"';
  for (const character of value) {
    switch (character) {
      case '"':
        literal += '\\"';
        break;
      case "\\":
        literal += "\\\\";
        break;
      case "\n":
        literal += "\\n";
        break;
      case "\r":
        literal += "\\r";
        break;
      case "\t":
        literal += "\\t";
        break;
      default: {
        const scalar = character.codePointAt(0)!;
        literal += scalar < 0x20 || (scalar >= 0x7f && scalar <= 0x9f) ||
            scalar === 0x2028 || scalar === 0x2029
          ? `\\u{${scalar.toString(16)}}`
          : character;
      }
    }
  }
  return literal + '"';
}
