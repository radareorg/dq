// C++ backend backed by demangled symbols, RTTI class facts, and vtable slots.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  ThrowNode,
  TryNode,
  TupleAssignmentNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import {
  BinaryOperator,
  FunctionType,
  type TypeMetadata,
  UnaryOperator,
} from "../ir/IRTypes.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
import type { CPlusPlusFunctionResolver } from "../semantics/CPlusPlus.ts";
import {
  CPlusPlusFunctionFact,
  cPlusPlusIdentifier,
  cPlusPlusQualifiedName,
} from "../semantics/CPlusPlusTypes.ts";
import {
  standardStream,
  streamOperator,
  streamTypeName,
} from "../semantics/CPlusPlusStreams.ts";
import { CCodeGenerator } from "./CCodeGenerator.ts";
import { cFunctionAttributes } from "./FunctionAttributes.ts";

export class CPlusPlusCodeGenerator extends CCodeGenerator {
  private aliases = new Map<string, string>();
  private variableTypes = new Map<string, string>();
  private needsStorage = new Set<string>();
  private entryRegisters = new Map<string, { name: string; type: string }>();
  private currentFunction?: CPlusPlusFunctionFact;

  constructor(
    humanizeSymbols = true,
    private resolver?: CPlusPlusFunctionResolver,
    recompile = false,
  ) {
    super(humanizeSymbols, recompile);
  }

  override generatePreamble(): string {
    return [
      "#include <cstdint>",
      "#include <cstdlib>",
      "#include <cstdio>",
      "#include <cstring>",
      "#include <iostream>",
    ].join("\n");
  }

  override generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    this.currentReturnType = sig.returnType;
    this.currentFunction = this.resolve(fn.addrRange?.[0], fn.name);
    this.aliases.clear();
    this.variableTypes.clear();
    this.entryRegisters.clear();
    this.needsStorage.clear();
    // Copies of the receiver and references are only aliases while the
    // slot is immutable. Registers in particular are often reused.
    const retain = (target: AstNode) => {
      if (target instanceof VarRefExpr) this.needsStorage.add(target.name);
    };
    walkAst(fn.body, (node, _parent, key) => {
      if (node instanceof AssignmentNode) retain(node.target);
      if (node instanceof TupleAssignmentNode) node.targets.forEach(retain);
      if (node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf) {
        retain(node.operand);
      }
      if (key === "iterationVariable") retain(node);
    });

    const machineParameters = [...(sig.parameters || [])];
    const sourceParameters = [...machineParameters];
    if (
      this.currentFunction && !this.currentFunction.owner &&
      sourceParameters[0]?.name === "this"
    ) {
      const owner = parseCTypeShape(sourceParameters[0].type.name);
      if (owner?.pointerDepth === 1) {
        this.currentFunction = {
          ...this.currentFunction,
          owner: owner.constFreeBase,
        };
      }
    }
    const instance = !!this.currentFunction?.owner &&
      !this.currentFunction.isStatic &&
      (sourceParameters[0]?.name === "this" ||
        sourceParameters.length > this.currentFunction.parameterTypes.length);
    if (instance) {
      const receiver = sourceParameters.shift();
      if (receiver) {
        this.aliases.set(receiver.name, "this");
        const storage = (receiver as any).storage;
        if (typeof storage === "string") {
          this.entryRegisters.set(storage, {
            name: "this",
            type: `${this.currentFunction?.owner} *`,
          });
        }
      }
      this.aliases.set("self", "this");
      if (this.currentFunction?.owner) {
        this.variableTypes.set("this", `${this.currentFunction.owner} *`);
      }
    }

    const params = sourceParameters.map((parameter, index) => {
      const name = cPlusPlusIdentifier(parameter.name || `arg${index + 1}`);
      const type = streamTypeName(
        this.currentFunction?.parameterTypes[index] ||
          this.sourceType(parameter.type?.name),
      );
      this.aliases.set(parameter.name, name);
      // Entry-value reads already carry parameter names in the AST. ABI
      // registers can be reused later and must retain their own names.
      const storage = (parameter as any).storage;
      if (typeof storage === "string") {
        this.entryRegisters.set(storage, { name, type });
      }
      this.variableTypes.set(name, type);
      return this.parameterDeclaration(type, name);
    });

    const method = this.currentFunction;
    const name = method
      ? cPlusPlusQualifiedName(method.qualifiedName)
      : this.cIdentifier(fn.name);
    const declaredReturn = streamTypeName(this.sourceType(
      method?.returnType ?? sig.returnType?.name,
    ));
    const inferredReturn = !method?.isConstructor && !method?.isDestructor &&
        declaredReturn === "void"
      ? this.inferredValueReturnType(fn.body)
      : undefined;
    const returnType = method?.isConstructor || method?.isDestructor
      ? ""
      : inferredReturn
      ? `${inferredReturn} `
      : `${declaredReturn} `;
    const qualifiers = method?.isConst ? " const" : "";
    let output = "";
    if (fn.annotation) output += `// ${this.singleLine(fn.annotation)}\n`;
    // A concrete function template body defines an explicit specialization.
    // Angle brackets in an enclosing class or operator name do not suffice.
    if (method && /^(?!operator\b)[A-Za-z_]\w*<.*>$/.test(method.name)) {
      output += "template <>\n";
    }
    const attributes = cFunctionAttributes(fn, true, !!method?.owner);
    // Access and static/virtual specifiers belong inside the class. Keep
    // them visible without making an out-of-class definition ill-formed.
    const access = method?.owner &&
      method.flags.find((flag) => /^(public|protected|private)$/.test(flag));
    const notes = [
      access,
      access && method?.isStatic && "static",
      access && method?.isVirtual && "virtual",
      attributes.notes,
    ].filter(Boolean).join(", ");
    output += `${attributes.prefix}${returnType}${name}(${
      params.join(", ")
    })${qualifiers} {${notes ? ` /* ${notes} */` : ""}\n`;
    output += this.generateBlock(fn.body, 1);
    output += "}\n";
    return output;
  }

  protected override renderStatement(
    node: AstNode,
    indentLevel: number,
  ): string {
    const pad = " ".repeat(indentLevel * 4);
    if (
      node instanceof ReturnNode &&
      (this.currentFunction?.isConstructor ||
        this.currentFunction?.isDestructor)
    ) {
      return node.expr instanceof CallExpr
        ? this.renderCallAndReturn(node, node.expr, indentLevel)
        : `${pad}return;`;
    }
    if (node.kind === AstKind.VariableDecl) {
      const declaration = node as VariableDeclNode;
      const init = declaration.initializer;
      const source = init instanceof VarRefExpr
        ? this.aliases.get(init.name)
        : undefined;
      if (
        source && !this.needsStorage.has(declaration.name) &&
        (source === "this" ||
          /&\s*$/.test(this.variableTypes.get(source) ?? ""))
      ) {
        this.aliases.set(declaration.name, source);
        return "";
      }
      this.variableTypes.set(
        this.aliases.get(declaration.name) || declaration.name,
        this.sourceType(declaration.typeDesc?.name),
      );
      const entry = !init && this.entryRegisters.get(declaration.name);
      if (entry) {
        let value = /&\s*$/.test(entry.type) ? `&${entry.name}` : entry.name;
        if (
          /[*&]/.test(entry.type) &&
          !/\*/.test(declaration.typeDesc?.name || "")
        ) {
          value = `reinterpret_cast<uintptr_t>(${value})`;
        }
        return `${pad}${
          this.parameterDeclaration(
            this.sourceType(declaration.typeDesc?.name),
            declaration.name,
          )
        } = ${value};`;
      }
    }
    if (node.kind === AstKind.Throw) {
      const thrown = node as ThrowNode;
      if (
        thrown.expr.kind === AstKind.VarRef &&
        (thrown.expr as VarRefExpr).name === "__current_exception"
      ) return `${pad}throw;`;
      if (
        thrown.expr.kind === AstKind.VarRef &&
        (thrown.expr as VarRefExpr).name === "__unresolved_exception"
      ) return `${pad}throw 0; // unresolved exception object`;
      // The exception type participates in dispatch, even with display
      // casts disabled. Preserve explicit scalar conversions here.
      if (thrown.expr instanceof CastExpr && !thrown.expr.registerTruncation) {
        return `${pad}throw static_cast<${thrown.expr.toType.name}>(${
          this.generateExpression(thrown.expr.expr, indentLevel)
        });`;
      }
      return `${pad}throw ${
        this.generateExpression(thrown.expr as ExprNode, indentLevel)
      };`;
    }
    if (node.kind === AstKind.Try) {
      return this.generateTry(node as TryNode, indentLevel);
    }
    return super.renderStatement(node, indentLevel);
  }

  protected override storageTypeName(node: VarRefExpr): string | undefined {
    return this.variableTypes.get(this.aliases.get(node.name) || node.name);
  }

  protected override integerPointer(value: string, type: string): string {
    return `reinterpret_cast<${type}>(${value})`;
  }

  protected override generateValue(
    node: AstNode,
    type: TypeMetadata | undefined,
    indent: number,
  ): string {
    if (node instanceof VarRefExpr && type) {
      const name = this.aliases.get(node.name) || node.name;
      const source = this.variableTypes.get(name);
      const target = parseCTypeShape(type.name);
      if (
        source && /[&*]\s*$/.test(source) && !target?.pointerDepth &&
        (target?.scalar?.category === "integer" || type.name === "uintptr_t")
      ) {
        return this.memoryAddress(node, indent);
      }
    }
    return super.generateValue(node, type, indent);
  }

  override generateExpression(node: AstNode, indentLevel = 0): string {
    if (node instanceof CastExpr && /\*/.test(node.toType.name)) {
      return `reinterpret_cast<${node.toType.name}>(${
        this.generateExpression(node.expr, indentLevel)
      })`;
    }
    if (
      node instanceof BinaryExpr &&
      [BinaryOperator.Add, BinaryOperator.Sub].includes(node.op) &&
      (this.isPointerExpression(node.left) ||
        this.isPointerExpression(node.right))
    ) {
      const operand = (expr: ExprNode) =>
        this.isPointerExpression(expr)
          ? `reinterpret_cast<uintptr_t>(${
            this.generateExpression(expr, indentLevel)
          })`
          : this.generateExpression(expr, indentLevel);
      return `(${operand(node.left)} ${node.op} ${operand(node.right)})`;
    }
    if (node instanceof MemExpr && !node.hardwareRegister) {
      const bits = (node.typeInfo as any)?.size;
      const elementType = node.typeInfo?.name === "float" ||
          node.typeInfo?.name === "double"
        ? node.typeInfo.name
        : `uint${bits}_t`;
      if (node.expr instanceof VarRefExpr) {
        const name = this.aliases.get(node.expr.name) || node.expr.name;
        const type = this.variableTypes.get(name);
        const reference = type && /&\s*$/.test(type);
        const shape = parseCTypeShape(type?.replace(/&+\s*$/, ""));
        // References are lvalues only for an access to the complete referent.
        if (
          reference && bits && shape?.scalar?.bits === bits &&
          !shape?.pointerDepth
        ) {
          return name;
        }
        if (
          !reference && shape?.pointerDepth === 1 &&
          shape?.scalar?.bits === bits
        ) return `*(${this.generateExpression(node.expr, indentLevel)})`;
      }
      if ([8, 16, 32, 64].includes(bits)) {
        const address = constantByteAddress(node.expr);
        if (address && address.offset % (bits / 8) === 0) {
          const name = this.aliases.get(address.base.name) || address.base.name;
          const type = this.variableTypes.get(name) || "";
          const reference = /&\s*$/.test(type);
          const readOnly = name === "this" && this.currentFunction?.isConst ||
            /\bconst\b[^*&]*[*&]\s*$/.test(type);
          return `reinterpret_cast<${
            readOnly ? "const " : ""
          }${elementType} *>(${reference ? "&" : ""}${
            this.generateExpression(address.base, indentLevel)
          })[${address.offset / (bits / 8)}]`;
        }
        return `*reinterpret_cast<${elementType} *>(${
          this.memoryAddress(node.expr, indentLevel)
        })`;
      }
    }
    if (node instanceof BinaryExpr && node.op === BinaryOperator.And) {
      const address = node.left instanceof ConstExpr ? node.right : node.left;
      const mask = node.left instanceof ConstExpr ? node.left : node.right;
      if (
        mask instanceof ConstExpr && Number(mask.value) === 0xffffffff &&
        (this.isPointerExpression(address) ||
          address instanceof UnaryExpr &&
            address.op === UnaryOperator.AddressOf)
      ) {
        return `(reinterpret_cast<uintptr_t>(${
          this.generateExpression(address, indentLevel)
        }) & ${this.unsignedMax(32)})`;
      }
    }
    if (node.kind === AstKind.VarRef) {
      const name = (node as VarRefExpr).name;
      if (/^0x[0-9a-f]+$/i.test(name)) return name;
      return this.aliases.get(name) || cPlusPlusIdentifier(name);
    }
    if (node.kind === AstKind.MemberAccess) {
      const member = node as MemberAccessExpr;
      const object = member.arrow
        ? this.generateAccessBase(member.object, indentLevel)
        : this.generateExpression(member.object, indentLevel);
      const op = member.arrow || object === "this" ||
          this.isPointerExpression(member.object)
        ? "->"
        : ".";
      return `${object}${op}${cPlusPlusIdentifier(member.member)}`;
    }
    return super.generateExpression(node, indentLevel);
  }

  /** IR addresses use byte offsets even when the source pointer names a class. */
  private memoryAddress(node: ExprNode, indentLevel: number): string {
    if (
      node instanceof BinaryExpr &&
      (node.op === BinaryOperator.Add || node.op === BinaryOperator.Sub)
    ) {
      return `(${this.memoryAddress(node.left, indentLevel)} ${node.op} ${
        this.memoryAddress(node.right, indentLevel)
      })`;
    }
    const text = this.generateExpression(node, indentLevel);
    if (node instanceof VarRefExpr) {
      const name = this.aliases.get(node.name) || node.name;
      const type = this.variableTypes.get(name) || "";
      if (/&\s*$/.test(type)) return `reinterpret_cast<uintptr_t>(&${text})`;
      if (/\*/.test(type)) return `reinterpret_cast<uintptr_t>(${text})`;
    }
    if (node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf) {
      return `reinterpret_cast<uintptr_t>(${text})`;
    }
    return text;
  }

  protected override generateCallExpression(
    call: CallExpr,
    indentLevel: number,
  ): string {
    if (call.callee) return super.generateCallExpression(call, indentLevel);
    if (call.cPlusPlusVirtualCall && call.receiver) {
      const { receiver, op } = this.renderMemberReceiver(
        call.receiver,
        call.cPlusPlusVirtualCall.owner,
        indentLevel,
      );
      const args = call.args.slice(1).map((argument) =>
        this.generateExpression(argument, indentLevel)
      ).join(", ");
      return `${receiver}${op}${
        cPlusPlusIdentifier(call.cPlusPlusVirtualCall.method)
      }(${args})`;
    }

    const method = this.resolve(call.targetAddr, call.func);
    if (method) {
      const op = streamOperator(method, call.args);
      if (op) {
        const [left, right] = call.args;
        const stream = standardStream(left) ??
          this.generateExpression(left, indentLevel);
        const value = this.streamOperand(
          right,
          method.parameterTypes.at(-1),
          indentLevel,
        );
        return `${stream} ${op} ${value}`;
      }
      const instance = !!method.owner && !method.isStatic &&
        call.args.length > method.parameterTypes.length;
      const receiver = instance ? call.args[0] : undefined;
      // Cap explicit arguments to the method's declared parameters so a
      // caller-saved leftover in an argument register (`x1` still holding the
      // previous call's value) is not rendered as an extra argument to a
      // no-arg method (`c->advance(10)`). A variadic tail (`...`) opts out.
      const start = instance ? 1 : 0;
      const variadic =
        method.parameterTypes[method.parameterTypes.length - 1] === "...";
      const argNodes = variadic
        ? call.args.slice(start)
        : call.args.slice(start, start + method.parameterTypes.length);
      const args = argNodes.map((argument, index) => {
        const value = this.generateExpression(argument, indentLevel);
        const type = method.parameterTypes[index];
        return type && /\*/.test(type) &&
            this.integerExpressionBits(argument) !== undefined
          ? this.integerPointer(value, type)
          : value;
      }).join(", ");
      if (method.isConstructor) {
        // Constructing `this` reads like a base-class initializer without
        // the receiver. Any other storage (a base subobject at an offset, a
        // stack local) keeps the receiver so the constructed object stays
        // visible.
        const receiverText = receiver
          ? this.generateExpression(receiver, indentLevel)
          : undefined;
        const shownArgs = receiverText && receiverText !== "this"
          ? [receiverText, args].filter((part) => part !== "").join(", ")
          : args;
        return `${
          cPlusPlusQualifiedName(method.owner || method.name)
        }(${shownArgs})`;
      }
      if (method.isDestructor && receiver) {
        const rendered = this.renderMemberReceiver(
          receiver,
          method.owner,
          indentLevel,
        );
        return `${rendered.receiver}${rendered.op}${
          cPlusPlusIdentifier(method.name)
        }()`;
      }
      if (receiver) {
        const rendered = this.renderMemberReceiver(
          receiver,
          method.owner,
          indentLevel,
        );
        // A direct call to a base implementation bypasses virtual dispatch.
        // An unqualified call here could invoke this override recursively.
        if (
          rendered.receiver === "this" && call.targetAddr !== undefined &&
          method.owner && this.currentFunction?.owner &&
          method.owner !== this.currentFunction.owner &&
          (method.isVirtual || method.name === this.currentFunction.name)
        ) return `${cPlusPlusQualifiedName(method.qualifiedName)}(${args})`;
        if (
          method.name === "operator()" && (method.isConst || method.isVirtual)
        ) {
          const object = rendered.op === "."
            ? rendered.receiver
            : `(*${rendered.receiver})`;
          return `${object}(${args})`;
        }
        return `${rendered.receiver}${rendered.op}${
          cPlusPlusQualifiedName(method.name)
        }(${args})`;
      }
      return `${cPlusPlusQualifiedName(method.qualifiedName)}(${args})`;
    }
    return super.generateCallExpression(call, indentLevel);
  }

  private streamOperand(
    node: ExprNode,
    type: string | undefined,
    indent: number,
  ): string {
    if (node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf) {
      if (type?.endsWith("&")) {
        return this.generateExpression(node.operand, indent);
      }
      if (type?.includes("(*)") && node.operand instanceof VarRefExpr) {
        const method = this.resolve(node.address?.absolute, node.operand.name);
        const manipulator =
          /^std::(?:__\w+::)?(endl|ends|flush|ws|hex|oct|dec|boolalpha|noboolalpha)(?:<.+>)?$/
            .exec(method?.qualifiedName ?? "");
        if (manipulator) return "std::" + manipulator[1];
      }
    }
    if (
      type === "char" && node instanceof ConstExpr &&
      typeof node.value !== "string"
    ) {
      return `static_cast<char>(${this.generateExpression(node, indent)})`;
    }
    const value = this.generateExpression(node, indent);
    return node instanceof CallExpr ? `(${value})` : value;
  }

  private generateTry(node: TryNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * 4);
    let output = `${pad}try {\n${
      this.generateBlock(node.tryBlock, indentLevel + 1)
    }${pad}}`;
    const clauses = this.normalizedCatchClauses(node);
    if (node.catchBlock && clauses.length > 0) {
      const variable = cPlusPlusIdentifier(node.catchVariable || "error");
      for (const clause of clauses) {
        const header = clause.catchAll || clause.kind === "cleanup"
          ? "..."
          : `const ${clause.type} &${variable}`;
        // A clause carries its own body once the shared landing pad's
        // selector dispatch has been split; otherwise every clause shows
        // the whole pad.
        const body = clause.body ?? node.catchBlock;
        output += ` catch (${header}) {\n${
          this.generateBlock(body, indentLevel + 1)
        }`;
        if (
          clause.kind === "cleanup" &&
          !this.blockEndsInThrow(body)
        ) output += `${" ".repeat((indentLevel + 1) * 4)}throw;\n`;
        output += `${pad}}`;
      }
    }
    if (node.finallyBlock) {
      output += `\n${pad}// finally / cleanup\n${
        this.generateBlock(node.finallyBlock, indentLevel)
      }`;
    }
    return output;
  }

  private normalizedCatchClauses(node: TryNode): TryNode["catchClauses"] {
    const source = node.catchClauses.length > 0
      ? node.catchClauses
      : [{ catchAll: true, kind: "catch" as const }];
    const seen = new Set<string>();
    return source
      .filter((clause) => clause.kind !== "filter")
      .filter((clause) => {
        const key = `${clause.kind}:${clause.type}:${clause.catchAll}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((left, right) =>
        Number(!!left.catchAll) - Number(!!right.catchAll)
      );
  }

  private blockEndsInThrow(block: BlockNode): boolean {
    return block.statements.at(-1)?.kind === AstKind.Throw;
  }

  /**
   * When no authoritative return type exists, derive a display type from the
   * widths of the returned values. Integer widths are trustworthy (they come
   * from load sizes and register classes); anything else stays `auto` rather
   * than guessing.
   */
  private inferredValueReturnType(body: BlockNode): string | undefined {
    const returns: ReturnNode[] = [];
    walkAst(body, (node) => {
      if (!(node instanceof ReturnNode) || !node.expr) return;
      if (
        node.expr instanceof CallExpr && node.expr.typeInfo?.name === "void"
      ) return;
      returns.push(node);
    });

    let bits = 0;
    for (const node of returns) {
      const width = this.integerExpressionBits(node.expr as ExprNode);
      if (width === undefined) return "auto";
      bits = Math.max(bits, width);
    }
    if (bits === 0) return undefined;
    return bits <= 32 ? "int" : "int64_t";
  }

  /**
   * Bit width of an integer-valued expression, or undefined when any part
   * could be a pointer, aggregate, or unknown-typed value.
   */
  private integerExpressionBits(
    node: ExprNode | undefined,
  ): number | undefined {
    if (!node) return undefined;
    const typeBits = (type: any): number | undefined => {
      if (!type || type.isPointer || type.isArray) return undefined;
      const name = String(type.name ?? "");
      const width = Number(type.bits ?? type.size ?? 0);
      if (
        !/^u?int[0-9]+_t$/.test(name) && name !== "int" && name !== "bool"
      ) {
        return undefined;
      }
      return Number.isFinite(width) && width > 0 && width <= 64
        ? width
        : undefined;
    };
    const own = typeBits((node as any).typeInfo);
    if (own !== undefined) return own;
    switch (node.kind) {
      case AstKind.Const: {
        const value = (node as ConstExpr).value;
        return typeof value === "number" && Number.isInteger(value)
          ? (Math.abs(value) <= 0x7fffffff ? 32 : 64)
          : undefined;
      }
      case AstKind.VarRef: {
        const raw = (node as VarRefExpr).name;
        const declared = this.variableTypes.get(this.aliases.get(raw) || raw);
        if (declared === "int" || declared === "bool") return 32;
        const match = declared?.match(/^u?int([0-9]+)_t$/);
        return match ? Number(match[1]) : undefined;
      }
      case AstKind.Binary: {
        const left = this.integerExpressionBits((node as any).left);
        const right = this.integerExpressionBits((node as any).right);
        return left !== undefined && right !== undefined
          ? Math.max(left, right)
          : undefined;
      }
      case AstKind.Unary:
        return this.integerExpressionBits((node as any).operand);
      case AstKind.Cast:
        return this.integerExpressionBits((node as any).expr);
      default:
        return undefined;
    }
  }

  private isPointerExpression(node: ExprNode): boolean {
    if (node.kind === AstKind.VarRef) {
      const raw = (node as VarRefExpr).name;
      const name = this.aliases.get(raw) || raw;
      return name === "this" || /\*/.test(this.variableTypes.get(name) || "");
    }
    return false;
  }

  private renderMemberReceiver(
    node: ExprNode,
    owner: string | undefined,
    indentLevel: number,
  ): { receiver: string; op: "." | "->" } {
    const receiver = this.generateExpression(node, indentLevel);
    if (receiver === "this" || this.isPointerExpression(node)) {
      return { receiver, op: "->" };
    }
    if (node.kind === AstKind.VarRef) {
      const raw = (node as VarRefExpr).name;
      const name = this.aliases.get(raw) || raw;
      if (/&/.test(this.variableTypes.get(name) || "")) {
        return { receiver, op: "." };
      }
    }
    if (owner) {
      return {
        receiver: `reinterpret_cast<${
          cPlusPlusQualifiedName(owner)
        } *>(${receiver})`,
        op: "->",
      };
    }
    return { receiver, op: "." };
  }

  private resolve(
    addr: number | undefined,
    name: string,
  ): CPlusPlusFunctionFact | undefined {
    return this.resolver?.(addr, name);
  }

  private sourceType(type: string | undefined): string {
    const value = String(type || "void").replace(/^type\./, "");
    return value === "unknown" ? "std::uintptr_t" : value;
  }

  protected override parameterDeclaration(type: string, name: string): string {
    const array = type.match(/^(.*?)(\s*\[[^\]]*\])$/);
    if (array) return `${array[1].trim()} ${name}${array[2]}`;
    return super.parameterDeclaration(type, name);
  }

  private singleLine(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }
}
