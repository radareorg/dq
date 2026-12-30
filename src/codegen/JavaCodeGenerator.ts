import { renderBoolean } from "./BooleanLiterals.ts";
import type { TypeInput } from "../types/CTypeParser.ts";
// Java backend for Dalvik/DEX decompilation.
//
// The high-level AST is intentionally language-neutral and still contains a
// few machine-level constructs. Java has no pointer dereference or goto, so
// unresolved memory accesses use explicit load/store helpers and gotos remain
// visible as comments. DEX method descriptors, when available, provide the
// authoritative method name, parameter types, and return type.

import {
  JvmCodeGenerator,
  type JvmMethodResolver,
} from "./JvmCodeGenerator.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  statementTerminates,
  storeAddressExpression,
} from "../ast/AstTraversal.ts";
import { recoverJvmLoops } from "../semantics/JvmLoops.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import {
  hasMethodFlag,
  javaIdentifier,
  type JavaMethodDescriptor,
  javaSimpleClassName,
  javaSourceType,
  JvmAllocations,
  jvmFunctionLayout,
  logicalArgs,
  methodNameFromFlag,
  methodOwnerFromFlag,
} from "../semantics/JavaTypes.ts";

export type JavaMethodResolver = JvmMethodResolver;

export class JavaCodeGenerator extends JvmCodeGenerator {
  private returnType = "void";
  private nestedLocals: string[] = [];

  private methodBody(body: BlockNode): string {
    this.nestedLocals = [];
    const code = this.generateBlock(body, 1);
    return this.nestedLocals.join("") + code;
  }

  prepareFunction(fn: FunctionNode) {
    recoverJvmLoops(fn, fn.signature.parameters.map((p) => p.name), "java");
  }

  generatePreamble(fn: FunctionNode): string {
    return this.jvmPreamble(fn, ";");
  }

  protected override sourceType = (name?: TypeInput): string => {
    const type = javaSourceType(name);
    if (type.includes(".")) this.referencedTypes.add(type);
    return type;
  };

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature;
    const rawMethod = this.methodResolver?.(fn.addrRange?.[0]) ?? fn.name;
    const {
      method,
      isStatic,
      isClassInit,
      isConstructor,
      machineParams,
      receiverRegister,
      parameterRegisters,
    } = jvmFunctionLayout(fn, rawMethod);
    this.currentOwner = method?.owner || "";
    this.beginMethod(receiverRegister, isClassInit);

    this.aliases.clear();
    this.families.clear();
    this.current.clear();
    if (method && receiverRegister) {
      this.aliases.set(receiverRegister, "this");
      this.registerLocal(receiverRegister, "this", method.owner);
    }
    const params = parameterRegisters.map((rawName, index) => {
      const type = method
        ? method.parameterTypes[index]
        : this.sourceType(machineParams[index].type);
      if (method) this.referencedTypes.add(type);
      const name = javaIdentifier(rawName);
      this.aliases.set(rawName, name);
      this.registerLocal(rawName, name, type);
      return `${type} ${name}`;
    });

    this.returnType = isConstructor
      ? "void"
      : method?.returnType ?? this.sourceType(sig.returnType);
    this.referencedTypes.add(this.returnType);
    const name = isConstructor
      ? javaSimpleClassName(method?.owner || methodOwnerFromFlag(fn.name))
      : javaIdentifier(method?.name || methodNameFromFlag(fn.name));
    const modifiers = this.methodModifiers(fn.name, isStatic, isConstructor);
    const returnPrefix = isConstructor ? "" : `${this.returnType} `;

    let out = "";
    if (fn.annotation) out += `// ${this.singleLineComment(fn.annotation)}\n`;
    if (isClassInit) {
      this.returnType = "void";
      out += "static {\n";
      out += this.methodBody(fn.body);
      out += "}\n";
      return out;
    }
    out += `${modifiers}${returnPrefix}${name}(${params.join(", ")}) {\n`;
    out += this.methodBody(fn.body);
    out += "}\n";
    return out;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    const pending = new JvmAllocations(({ statement, allocation }, init) => {
      const expression = init &&
        this.generateMethodCall(init.call, init.method);
      out += this.generateAllocationStatement(
        statement,
        allocation,
        indentLevel,
        expression,
      ) + "\n";
    });
    for (const stmt of block.statements) {
      if (
        this.recompile && this.classInitializer &&
        stmt.kind === AstKind.Return &&
        !((stmt as ReturnNode).expr) && stmt === block.statements.at(-1) &&
        indentLevel === 1
      ) continue;
      if (!pending.consume(stmt)) {
        out += this.generateStatement(stmt, indentLevel) + "\n";
      }
    }
    pending.flush();
    return out;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const initializer = n.initializer as ExprNode | undefined;
        const type = this.valueType(initializer) ??
          this.sourceType(n.typeInfo);
        const name = this.declareVariable(n.name, type);
        const init = initializer
          ? ` = ${this.assignmentValue(type, initializer)}`
          : "";
        return `${pad}${type} ${name}${init};`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        if (this.returnType === "void") {
          if (n.expr?.kind === AstKind.Call) {
            return `${pad}${
              this.generateExpression(n.expr as ExprNode)
            };\n${pad}return;`;
          }
          return `${pad}return;`;
        }
        const expr = n.expr
          ? ` ${this.assignmentValue(this.returnType, n.expr as ExprNode)}`
          : "";
        return `${pad}return${expr};`;
      }
      case AstKind.Block: {
        const block = node as BlockNode;
        const label = block.breakLabel ? block.breakLabel + ": " : "";
        const body = this.generateBlock(block, indentLevel + 1);
        return `${pad}${label}{\n${body}${pad}}`;
      }
      case AstKind.Break: {
        const label = (node as BreakNode).loopLabel;
        return `${pad}break${label ? " " + label : ""};`;
      }
      case AstKind.Continue:
        return `${pad}continue;`;
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${pad}${javaIdentifier(n.name)}: ;`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        return `${pad}// goto ${javaIdentifier(n.label)};`;
      }
      case AstKind.ExprStmt: {
        const n = node as ExprStmtNode;
        const expression = n.expr as ExprNode;
        const text = this.generateExpression(expression);
        // Java only permits calls, allocations, assignments, and increments
        // as expression statements. Reflow assignments are statement nodes;
        // among expression nodes only calls are guaranteed legal here.
        return expression.kind === AstKind.Call
          ? `${pad}${text};`
          : `${pad}// ${this.singleLineComment(text)};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const value = this.generateExpression(n.value as ExprNode);
        const address = storeAddressExpression(n.target as ExprNode);
        if (address) {
          return `${pad}store(${this.generateExpression(address)}, ${value});`;
        }
        if (n.target.kind === AstKind.VarRef) {
          return this.generateVariableAssignment(
            (n.target as VarRefExpr).name,
            value,
            this.valueType(n.value as ExprNode),
            indentLevel,
          );
        }
        const target = this.generateExpression(n.target as ExprNode);
        return `${pad}${target} = ${value};`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let result = `${pad}if (${
          this.condition(n.condition as ExprNode)
        }) {\n`;
        result += this.branch(n.thenBlock, indentLevel + 1);
        result += `${pad}}`;
        if (n.elseBlock) {
          result += ` else {\n${
            this.branch(n.elseBlock, indentLevel + 1)
          }${pad}}`;
        }
        return result;
      }
      case AstKind.Loop:
        return this.generateLoop(node as LoopNode, indentLevel);
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      case AstKind.SwitchCase:
        return this.generateCase(node as SwitchCase, indentLevel);
      case AstKind.Throw:
        return `${pad}throw ${
          this.generateExpression((node as ThrowNode).expr as ExprNode)
        };`;
      case AstKind.Try:
        return this.generateTry(node as TryNode, indentLevel);
      default:
        return `${pad}// Unsupported statement: ${AstKind[node.kind]}`;
    }
  }

  // A register reused for a return value on an exiting path still holds
  // its previous value on the path that continues past the conditional.
  private branch(block: BlockNode, level: number): string {
    if (!this.recompile || !statementTerminates(block)) {
      return this.generateBlock(block, level);
    }
    const aliases = new Map(this.aliases);
    const current = new Map(this.current);
    const body = this.generateBlock(block, level);
    this.aliases = aliases;
    this.current = current;
    return body;
  }

  private generateTry(n: TryNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    let out = `${pad}try {\n${
      this.generateBlock(n.tryBlock, indentLevel + 1)
    }${pad}}`;
    const clauses = n.catchClauses.length > 0
      ? n.catchClauses
      : [{} as (typeof n.catchClauses)[number]];
    const variable = javaIdentifier(n.catchVariable || "e");
    for (const clause of clauses) {
      const type = clause.catchAll || !clause.type
        ? "Throwable"
        : this.sourceType(clause.type);
      const body = clause.body ?? n.catchBlock;
      if (!body) continue;
      out += ` catch (${type} ${variable}) {\n${
        this.generateBlock(body, indentLevel + 1)
      }${pad}}`;
    }
    if (n.finallyBlock) {
      out += ` finally {\n${
        this.generateBlock(n.finallyBlock, indentLevel + 1)
      }${pad}}`;
    }
    return out;
  }

  private generateLoop(n: LoopNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    switch (n.loopType) {
      case LoopType.DoWhile:
        return `${pad}do {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}} while (${this.condition(n.condition as ExprNode)});`;
      case LoopType.While:
        return `${pad}while (${this.condition(n.condition as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
      case LoopType.For: {
        const init = n.init ? this.inlineStatement(n.init) : "";
        const condition = n.condition
          ? this.condition(n.condition as ExprNode)
          : "true";
        const iteration = this.forIteration(n.iter);
        return `${pad}for (${init}; ${condition}; ${iteration}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
      }
      case LoopType.ForIn:
        return `${pad}for (Object ${
          this.generateExpression(n.iterationVariable as ExprNode)
        } : ${this.generateExpression(n.iterable as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
    }
  }

  private forIteration(node: AstNode | undefined): string {
    if (!node) return "";
    const statements = node.kind === AstKind.Block
      ? (node as BlockNode).statements
      : [node];
    return statements.map((statement) => this.inlineStatement(statement))
      .filter(Boolean).join(", ");
  }

  private inlineStatement(node: AstNode): string {
    const text = this.generateStatement(node, 0).trim();
    return text.startsWith("//") ? "" : text.replace(/;$/, "");
  }

  private generateSwitch(n: SwitchNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    let result = `${pad}switch (${
      this.generateExpression(n.expr as ExprNode)
    }) {\n`;
    for (const branch of n.cases) {
      result += this.generateCase(branch, indentLevel + 1) + "\n";
    }
    return result + `${pad}}`;
  }

  private generateCase(branch: SwitchCase, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    const label = branch.label === "default"
      ? "default"
      : `case ${branch.label}`;
    let result = `${pad}${label}:`;
    if (branch.body.statements.length > 0) {
      result += `\n${
        this.generateBlock(branch.body, indentLevel + 1).replace(/\n$/, "")
      }`;
    }
    return result;
  }

  protected condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    if (this.isBooleanExpression(expr)) return text;
    return `(${text}) != 0`;
  }

  private isBooleanExpression(expr: ExprNode): boolean {
    return isBooleanShaped(expr) ||
      this.sourceType(expr.typeInfo) === "boolean";
  }

  protected generateBinary(n: BinaryExpr): string {
    // `b != 0` / `b == 0` on a boolean value is `b` / `!b`.
    if (
      (n.op === BinaryOperator.Eq || n.op === BinaryOperator.Ne) &&
      (n.right as ExprNode).kind === AstKind.Const &&
      (n.right as ConstExpr).value === 0 &&
      this.isBooleanExpression(n.left as ExprNode) &&
      (n.left as ExprNode).kind !== AstKind.Const
    ) {
      const inner = this.generateExpression(n.left as ExprNode);
      return n.op === BinaryOperator.Ne ? inner : `!${inner}`;
    }
    // A reference compared with 0 is a null test.
    if (
      (n.op === BinaryOperator.Eq || n.op === BinaryOperator.Ne) &&
      (n.right as ExprNode).kind === AstKind.Const &&
      (n.right as ConstExpr).value === 0 &&
      this.isReferenceExpression(n.left as ExprNode)
    ) {
      return `(${this.generateExpression(n.left as ExprNode)} ${n.op} null)`;
    }
    const left = this.generateExpression(n.left as ExprNode);
    const right = this.generateExpression(n.right as ExprNode);
    switch (n.op) {
      case BinaryOperator.InstanceOf:
        return `(${left} instanceof ${right})`;
      case BinaryOperator.SDiv:
        return `(${left} / ${right})`;
      case BinaryOperator.SMod:
        return `(${left} % ${right})`;
      case BinaryOperator.Shr:
        return `(${left} >>> ${right})`;
      case BinaryOperator.Sar:
        return `(${left} >> ${right})`;
      case BinaryOperator.RotL:
        return `Long.rotateLeft(${left}, (int) ${right})`;
      case BinaryOperator.RotR:
        return `Long.rotateRight(${left}, (int) ${right})`;
      case BinaryOperator.SignExt:
        return `((${this.signExtensionType(n.right as ExprNode)}) ${left})`;
      default:
        return `(${left} ${n.op} ${right})`;
    }
  }

  private isReferenceExpression(expr: ExprNode): boolean {
    const type = this.valueType(expr) ??
      this.sourceType(expr.typeInfo);
    if (!type) return false;
    if (expr.kind === AstKind.VarRef) {
      const known = this.current.get((expr as VarRefExpr).name)?.type;
      if (known) return !this.isPrimitiveType(known);
    }
    return !this.isPrimitiveType(type) && type !== "Object";
  }

  private signExtensionType(width: ExprNode): string {
    if (width.kind !== AstKind.Const) return "long";
    const bits = Number((width as ConstExpr).value);
    if (bits <= 8) return "byte";
    if (bits <= 16) return "short";
    if (bits <= 32) return "int";
    return "long";
  }

  /** Dalvik lifter helpers with a fixed Java spelling. */
  protected generateSpecialCall(n: CallExpr): string | undefined {
    const args = n.args;
    switch (n.func) {
      case "__compare": {
        const type = String(n.compareType || "long");
        const box = type === "float"
          ? "Float"
          : type === "double"
          ? "Double"
          : "Long";
        return `${box}.compare(${this.generateExpression(args[0])}, ${
          this.generateExpression(args[1])
        })`;
      }
      case "__monitor_enter":
        return `/* monitor-enter */ synchronized (${
          this.generateExpression(args[0])
        }) {}`;
      case "__monitor_exit":
        return `/* monitor-exit ${this.generateExpression(args[0])} */`;
      case "__fill_array_data":
        return this.generateExpression(args[0]);
      case "__string_template":
        return args.map((arg) => this.generateExpression(arg)).join(" + ") ||
          '""';
      default:
        return undefined;
    }
  }

  protected generateAllocation(call: CallExpr): string {
    const descriptor = call.allocationType!;
    const args = call.args.map((arg) => this.generateExpression(arg));
    if (call.arrayLiteral) {
      const type = this.sourceType(descriptor);
      const element = descriptor.replace(/^\[/, "");
      const typed = call.args.map((arg) => {
        if (arg.kind === AstKind.Const && this.sourceType(element) === "char") {
          const code = (arg as ConstExpr).value;
          return typeof code === "number"
            ? this.charLiteral(code)
            : this.generateExpression(arg);
        }
        return this.generateExpression(arg);
      });
      return `new ${type}{${typed.join(", ")}}`;
    }
    if (call.constructed) {
      return `new ${this.sourceType(descriptor)}(${args.join(", ")})`;
    }
    if (descriptor.startsWith("[")) {
      const length = args[0] ?? this.generateExpression(
        CallExpr.unknownValue(call.addrRange, "missing array length"),
      );
      const type = this.sourceType(descriptor);
      const dimensions = (type.match(/\[\]/g) || []).length;
      const element = type.replace(/\[\]/g, "");
      return `new ${element}[${length}]${"[]".repeat(dimensions - 1)}`;
    }
    return `new ${this.sourceType(descriptor)}(${args.join(", ")})`;
  }

  private generateAllocationStatement(
    statement: AssignmentNode | VariableDeclNode,
    allocation: CallExpr,
    indentLevel: number,
    expression = this.generateAllocation(allocation),
  ): string {
    const pad = this.pad(indentLevel);
    if (statement.kind === AstKind.VariableDecl) {
      const declaration = statement as VariableDeclNode;
      const type = this.sourceType(allocation.allocationType);
      const name = this.declareVariable(declaration.name, type);
      return `${pad}${type} ${name} = ${expression};`;
    }
    const assignment = statement as AssignmentNode;
    if (assignment.target.kind === AstKind.VarRef) {
      return this.generateVariableAssignment(
        (assignment.target as VarRefExpr).name,
        expression,
        this.sourceType(allocation.allocationType),
        indentLevel,
      );
    }
    return `${pad}${
      this.generateExpression(assignment.target as ExprNode)
    } = ${expression};`;
  }

  private generateVariableAssignment(
    rawName: string,
    value: string,
    type: string | undefined,
    indentLevel: number,
  ): string {
    const pad = this.pad(indentLevel);
    const current = this.current.get(rawName)?.type;
    const sourceName = this.aliases.get(rawName);
    const canRedeclare = /^[vp]\d+$/i.test(rawName) &&
      type !== undefined && type !== "void" && sourceName !== "this";
    if (canRedeclare && (!sourceName || (current && current !== type))) {
      const name = this.declareVariable(
        rawName,
        type!,
        this.families.has(rawName),
      );
      // A register first assigned in a branch can be read after the join.
      // Keep the assignment in place and let javac check definite assignment.
      if (this.recompile && indentLevel > 1) {
        this.nestedLocals.push(`${this.pad(1)}${type} ${name};\n`);
        return `${pad}${name} = ${value};`;
      }
      return `${pad}${type} ${name} = ${value};`;
    }
    return `${pad}${sourceName ?? javaIdentifier(rawName)} = ${value};`;
  }

  protected generateMethodCall(
    call: CallExpr,
    method: JavaMethodDescriptor,
  ): string {
    const kind = String(call.callKind || "").toLowerCase();
    const isConstructor = method.name === "<init>";
    const { receiver, args: logical } = logicalArgs(call, method);
    const args = logical.map((arg, index) => {
      const value = this.generateExpression(arg);
      if (!this.recompile) return value;
      // Dalvik represents narrow arguments as integers. Restore the selected
      // overload (e.g. StringBuilder.append(char) versus append(int)).
      const type = method.parameterTypes[index];
      if (["char", "byte", "short"].includes(type)) {
        return `(${type}) (${value})`;
      }
      return value;
    }).join(", ");
    if (
      this.recompile && !receiver &&
      method.owner === "kotlin.jvm.internal.Intrinsics" &&
      ["checkNotNullParameter", "checkNotNullExpressionValue"].includes(
        method.name,
      ) &&
      method.parameterDescriptors.join("") ===
        "Ljava/lang/Object;Ljava/lang/String;"
    ) {
      return `java.util.Objects.requireNonNull(${args})`;
    }

    if (isConstructor) {
      const receiverText = receiver
        ? this.generateExpression(receiver)
        : undefined;
      if (receiverText === "this") {
        return method.owner === this.currentOwner
          ? `this(${args})`
          : `super(${args})`;
      }
      this.referencedTypes.add(method.owner);
      return `new ${method.owner}(${args})`;
    }
    const name = javaIdentifier(method.name);
    if (kind.includes("super")) return `super.${name}(${args})`;
    if (receiver) {
      return `${this.generateExpression(receiver)}.${name}(${args})`;
    }
    this.referencedTypes.add(method.owner);
    return `${method.owner}.${name}(${args})`;
  }

  protected override symbolReference(raw: string): string {
    return this.aliases.get(raw) ?? super.symbolReference(raw);
  }

  protected override valueType(node: AstNode | undefined): string | undefined {
    if (this.recompile && node?.kind === AstKind.VarRef) {
      const known = this.current.get((node as VarRefExpr).name)?.type;
      if (known) return known;
    }
    return super.valueType(node);
  }

  private assignmentValue(type: string, expr: ExprNode): string {
    const bit = type === "boolean"
      ? renderBoolean(expr, (v) => this.condition(v))
      : undefined;
    if (bit !== undefined) return bit;
    return this.generateExpression(expr);
  }

  private methodModifiers(
    rawName: string,
    isStatic: boolean,
    isConstructor: boolean,
  ): string {
    const modifiers: string[] = [];
    for (const access of ["public", "protected", "private"]) {
      if (hasMethodFlag(rawName, access)) {
        modifiers.push(access);
        break;
      }
    }
    if (isStatic && !isConstructor) modifiers.push("static");
    if (hasMethodFlag(rawName, "final") && !isConstructor) {
      modifiers.push("final");
    }
    if (hasMethodFlag(rawName, "synchronized")) modifiers.push("synchronized");
    return modifiers.length > 0 ? modifiers.join(" ") + " " : "";
  }
}
