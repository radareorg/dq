// Java backend for Dalvik/DEX decompilation.
//
// The high-level AST is intentionally language-neutral and still contains a
// few machine-level constructs. Java has no pointer dereference or goto, so
// unresolved memory accesses use explicit load/store helpers and gotos remain
// visible as comments. DEX method descriptors, when available, provide the
// authoritative method name, parameter types, and return type.

import { CodeGenerator } from "./codegen.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  EnumConstExpr,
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
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, FunctionType } from "../ir/IRTypes.ts";
import {
  javaIdentifier,
  type JavaMethodDescriptor,
  javaQualifiedName,
  javaSimpleClassName,
  javaSourceType,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import { isRegisterCallTarget } from "../utils/SymbolName.ts";

export type JavaMethodResolver = (addr: number) => string | undefined;

export class JavaCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  private returnType = "void";
  private currentOwner = "";
  private aliases = new Map<string, string>();
  private variableTypes = new Map<string, string>();
  private variableCounters = new Map<string, number>();

  constructor(
    private humanizeSymbols = true,
    private methodResolver?: JavaMethodResolver,
  ) {}

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    const rawMethod = this.methodResolver?.(fn.addrRange?.[0]) ?? fn.name;
    const method = parseJavaMethodDescriptor(rawMethod);
    const isStatic = this.hasFlag(fn.name, "static");
    const isClassInit = method?.name === "<clinit>" ||
      /\.method\._clinit_/.test(fn.name);
    const isConstructor = !isClassInit && (method?.name === "<init>" ||
      this.hasFlag(fn.name, "constructor"));
    this.currentOwner = method?.owner || "";

    this.aliases.clear();
    this.variableTypes.clear();
    this.variableCounters.clear();
    const machineParams = [...(sig.parameters || [])];
    if (method && !isStatic && machineParams.length > 0) {
      const receiver = machineParams.shift()!;
      this.aliases.set(receiver.name, "this");
      this.variableTypes.set(receiver.name, method.owner);
    }

    let machineParameterIndex = 0;
    const params = method
      ? method.parameterTypes.map((type, index) => {
        const source = machineParams[machineParameterIndex];
        const descriptor = method.parameterDescriptors[index];
        machineParameterIndex += descriptor === "J" || descriptor === "D"
          ? 2
          : 1;
        const rawName = source?.name || `arg${index}`;
        const name = javaIdentifier(rawName);
        this.aliases.set(rawName, name);
        this.variableTypes.set(rawName, type);
        this.variableCounters.set(rawName, 0);
        return `${type} ${name}`;
      })
      : machineParams.map((param, index) => {
        const rawName = param.name || `arg${index}`;
        const name = javaIdentifier(rawName);
        this.aliases.set(rawName, name);
        const type = javaSourceType(param.type?.name);
        this.variableTypes.set(rawName, type);
        this.variableCounters.set(rawName, 0);
        return `${type} ${name}`;
      });

    this.returnType = isConstructor
      ? "void"
      : method?.returnType ?? javaSourceType(sig.returnType?.name);
    const name = isConstructor
      ? javaSimpleClassName(method?.owner || this.ownerFromFlag(fn.name))
      : javaIdentifier(method?.name || this.methodFromFlag(fn.name));
    const modifiers = this.methodModifiers(fn.name, isStatic, isConstructor);
    const returnPrefix = isConstructor ? "" : `${this.returnType} `;

    let out = "";
    if (fn.annotation) out += `// ${this.singleLineComment(fn.annotation)}\n`;
    if (isClassInit) {
      this.returnType = "void";
      out += "static {\n";
      out += this.generateBlock(fn.body, 1);
      out += "}\n";
      return out;
    }
    out += `${modifiers}${returnPrefix}${name}(${params.join(", ")}) {\n`;
    out += this.generateBlock(fn.body, 1);
    out += "}\n";
    return out;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    const pending = new Map<
      string,
      { statement: AssignmentNode | VariableDeclNode; allocation: CallExpr }
    >();
    for (const stmt of block.statements) {
      const allocation = this.allocationStatement(stmt);
      if (allocation) {
        const previous = pending.get(allocation.name);
        if (previous) {
          out += this.generateAllocationStatement(
            previous.statement,
            previous.allocation,
            indentLevel,
          ) + "\n";
        }
        pending.set(allocation.name, {
          statement: allocation.statement,
          allocation: allocation.allocation,
        });
        continue;
      }

      const constructor = this.constructorStatement(stmt);
      if (constructor) {
        const receiver = constructor.call.args[0];
        const receiverName = receiver?.kind === AstKind.VarRef
          ? (receiver as VarRefExpr).name
          : undefined;
        const allocated = receiverName ? pending.get(receiverName) : undefined;
        if (allocated) {
          const expression = this.generateJavaMethodCall(
            constructor.call,
            constructor.method,
          );
          out += this.generateAllocationStatement(
            allocated.statement,
            allocated.allocation,
            indentLevel,
            expression,
          ) + "\n";
          pending.delete(receiverName!);
          continue;
        }
      }

      out += this.generateStatement(stmt, indentLevel) + "\n";
    }
    for (const allocated of pending.values()) {
      out += this.generateAllocationStatement(
        allocated.statement,
        allocated.allocation,
        indentLevel,
      ) + "\n";
    }
    return out;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const initializer = n.initializer as ExprNode | undefined;
        const type = this.expressionType(initializer) ??
          javaSourceType(n.typeDesc?.name);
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
      case AstKind.Break:
        return `${pad}break;`;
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
        const address = this.storeAddress(n.target as ExprNode);
        if (address !== undefined) return `${pad}store(${address}, ${value});`;
        if (n.target.kind === AstKind.VarRef) {
          return this.generateVariableAssignment(
            (n.target as VarRefExpr).name,
            value,
            this.expressionType(n.value as ExprNode),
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
        result += this.generateBlock(n.thenBlock, indentLevel + 1);
        result += `${pad}}`;
        if (n.elseBlock) {
          result += ` else {\n${
            this.generateBlock(n.elseBlock, indentLevel + 1)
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

  public generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Const:
        return this.generateConst(node as ConstExpr);
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.enumName
          ? `${javaQualifiedName(n.enumName)}.${javaIdentifier(n.name)}`
          : javaIdentifier(n.name);
      }
      case AstKind.VarRef: {
        const name = (node as VarRefExpr).name;
        return this.aliases.get(name) ?? this.symbolReference(name);
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `${this.generateExpression(n.object)}.${
          javaIdentifier(n.member)
        }`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        const operand = this.generateExpression(n.operand as ExprNode);
        if (String(n.op) === "*") return `load(${operand})`;
        if (String(n.op) === "&") return operand;
        return `(${n.op}${operand})`;
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast: {
        const n = node as CastExpr;
        const type = javaSourceType(n.toType?.name);
        return `((${type}) ${this.generateExpression(n.expr as ExprNode)})`;
      }
      case AstKind.Deref:
        return `load(${this.generateExpression((node as MemExpr).expr)})`;
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(${this.condition(n.condition)} ? ${
          this.generateExpression(n.whenTrue)
        } : ${this.generateExpression(n.whenFalse)})`;
      }
      default:
        return "/* unsupported expression */ null";
    }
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
        : javaSourceType(clause.type);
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

  private condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    if (this.isBooleanExpression(expr)) return text;
    return `(${text}) != 0`;
  }

  private isBooleanExpression(expr: ExprNode): boolean {
    const type = javaSourceType((expr.typeInfo as any)?.name);
    if (type === "boolean") return true;
    if (expr.kind === AstKind.Binary) {
      return [
        BinaryOperator.Eq,
        BinaryOperator.Ne,
        BinaryOperator.Lt,
        BinaryOperator.Le,
        BinaryOperator.Gt,
        BinaryOperator.Ge,
        BinaryOperator.LogAnd,
        BinaryOperator.LogOr,
      ].includes((expr as BinaryExpr).op);
    }
    return expr.kind === AstKind.Unary &&
      String((expr as UnaryExpr).op) === "!";
  }

  private generateConst(n: ConstExpr): string {
    if (n.literalKind === "class") {
      return `${javaQualifiedName(String(n.value))}.class`;
    }
    if (typeof n.value === "string") {
      return JSON.stringify(n.value).replace(/\u2028/g, "\\u2028").replace(
        /\u2029/g,
        "\\u2029",
      );
    }
    const type = javaSourceType(
      (n as any).javaType ?? (n.typeInfo as any)?.name,
    );
    if (type === "boolean" && (n.value === 0 || n.value === 1)) {
      return n.value === 1 ? "true" : "false";
    }
    if (type === "char" && Number.isInteger(n.value)) {
      return this.charLiteral(n.value);
    }
    if (type === "long" && Number.isInteger(n.value)) return `${n.value}L`;
    if (type === "float" && Number.isFinite(n.value)) {
      return `${Number.isInteger(n.value) ? `${n.value}.0` : n.value}f`;
    }
    if (type === "double" && Number.isInteger(n.value)) return `${n.value}.0`;
    if (Number.isNaN(n.value)) return "Double.NaN";
    if (n.value === Infinity) return "Double.POSITIVE_INFINITY";
    if (n.value === -Infinity) return "Double.NEGATIVE_INFINITY";
    if (
      Number.isInteger(n.value) &&
      (n.value > 0x7fffffff || n.value < -0x80000000)
    ) return `${n.value}L`;
    return String(n.value);
  }

  private charLiteral(code: number): string {
    switch (code) {
      case 0x27:
        return "'\\''";
      case 0x5c:
        return "'\\\\'";
      case 0x0a:
        return "'\\n'";
      case 0x0d:
        return "'\\r'";
      case 0x09:
        return "'\\t'";
    }
    if (code >= 0x20 && code < 0x7f) return `'${String.fromCharCode(code)}'`;
    return `'\\u${code.toString(16).padStart(4, "0")}'`;
  }

  private generateBinary(n: BinaryExpr): string {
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
    const type = this.expressionType(expr) ??
      javaSourceType((expr.typeInfo as any)?.name);
    if (!type) return false;
    if (expr.kind === AstKind.VarRef) {
      const known = this.variableTypes.get((expr as VarRefExpr).name);
      if (known) return !this.isPrimitiveType(known);
    }
    return !this.isPrimitiveType(type) && type !== "Object";
  }

  private isPrimitiveType(type: string): boolean {
    return [
      "boolean",
      "byte",
      "char",
      "short",
      "int",
      "long",
      "float",
      "double",
      "void",
    ].includes(type);
  }

  private signExtensionType(width: ExprNode): string {
    if (width.kind !== AstKind.Const) return "long";
    const bits = Number((width as ConstExpr).value);
    if (bits <= 8) return "byte";
    if (bits <= 16) return "short";
    if (bits <= 32) return "int";
    return "long";
  }

  private generateCall(n: CallExpr): string {
    if (n.allocationType) return this.generateAllocation(n);
    const special = this.generateSpecialCall(n);
    if (special !== undefined) return special;
    if (isRegisterCallTarget(n.func)) {
      const args = n.args.map((arg) => this.generateExpression(arg)).join(", ");
      return `invoke(${this.symbolReference(n.func)}${
        args ? `, ${args}` : ""
      })`;
    }

    const method = parseJavaMethodDescriptor(n.func);
    if (method) return this.generateJavaMethodCall(n, method);

    const args = n.args.map((arg) => this.generateExpression(arg)).join(", ");
    return `${this.callableName(n.func)}(${args})`;
  }

  /** Dalvik lifter helpers with a fixed Java spelling. */
  private generateSpecialCall(n: CallExpr): string | undefined {
    const args = n.args;
    switch (n.func) {
      case "__compare": {
        const type = String((n as any).compareType || "long");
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
      case "__const_string":
        return `/* string @ ${this.generateExpression(args[0])} */ ""`;
      case "__fill_array_data":
        return this.generateExpression(args[0]);
      case "__string_template":
        return args.map((arg) => this.generateExpression(arg)).join(" + ") ||
          '""';
      default:
        return undefined;
    }
  }

  private generateAllocation(call: CallExpr): string {
    const descriptor = call.allocationType!;
    const args = call.args.map((arg) => this.generateExpression(arg));
    if ((call as any).arrayLiteral) {
      const type = javaSourceType(descriptor);
      const element = descriptor.replace(/^\[/, "");
      const typed = call.args.map((arg) => {
        if (arg.kind === AstKind.Const && javaSourceType(element) === "char") {
          const code = (arg as ConstExpr).value;
          return typeof code === "number"
            ? this.charLiteral(code)
            : this.generateExpression(arg);
        }
        return this.generateExpression(arg);
      });
      return `new ${type}{${typed.join(", ")}}`;
    }
    if ((call as any).constructed) {
      return `new ${javaSourceType(descriptor)}(${args.join(", ")})`;
    }
    if (descriptor.startsWith("[")) {
      const type = javaSourceType(descriptor);
      const dimensions = (type.match(/\[\]/g) || []).length;
      const element = type.replace(/\[\]/g, "");
      return `new ${element}[${args[0] || "0"}]${"[]".repeat(dimensions - 1)}`;
    }
    return `new ${javaSourceType(descriptor)}(${args.join(", ")})`;
  }

  private allocationStatement(node: AstNode): {
    name: string;
    statement: AssignmentNode | VariableDeclNode;
    allocation: CallExpr;
  } | undefined {
    if (node.kind === AstKind.VariableDecl) {
      const declaration = node as VariableDeclNode;
      const initializer = declaration.initializer as ExprNode | undefined;
      if (initializer?.kind === AstKind.Call) {
        const call = initializer as CallExpr;
        if (call.allocationType && !call.allocationType.startsWith("[")) {
          return {
            name: declaration.name,
            statement: declaration,
            allocation: call,
          };
        }
      }
      return undefined;
    }
    if (node.kind !== AstKind.Assignment) return undefined;
    const assignment = node as AssignmentNode;
    if (
      assignment.target.kind !== AstKind.VarRef ||
      assignment.value.kind !== AstKind.Call
    ) return undefined;
    const call = assignment.value as CallExpr;
    return call.allocationType && !call.allocationType.startsWith("[")
      ? {
        name: (assignment.target as VarRefExpr).name,
        statement: assignment,
        allocation: call,
      }
      : undefined;
  }

  private constructorStatement(node: AstNode): {
    call: CallExpr;
    method: JavaMethodDescriptor;
  } | undefined {
    if (node.kind !== AstKind.ExprStmt) return undefined;
    const expression = (node as ExprStmtNode).expr;
    if (expression.kind !== AstKind.Call) return undefined;
    const call = expression as CallExpr;
    const method = parseJavaMethodDescriptor(call.func);
    return method?.name === "<init>" ? { call, method } : undefined;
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
      const type = javaSourceType(allocation.allocationType);
      const name = this.declareVariable(declaration.name, type);
      return `${pad}${type} ${name} = ${expression};`;
    }
    const assignment = statement as AssignmentNode;
    if (assignment.target.kind === AstKind.VarRef) {
      return this.generateVariableAssignment(
        (assignment.target as VarRefExpr).name,
        expression,
        javaSourceType(allocation.allocationType),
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
    const current = this.variableTypes.get(rawName);
    const sourceName = this.aliases.get(rawName);
    const canRedeclare = /^[vp]\d+$/i.test(rawName) &&
      type !== undefined && type !== "void" && sourceName !== "this";
    if (!sourceName && canRedeclare) {
      const name = this.declareVariable(rawName, type!);
      return `${pad}${type} ${name} = ${value};`;
    }
    if (canRedeclare && current && current !== type) {
      const name = this.declareVariable(rawName, type!, true);
      return `${pad}${type} ${name} = ${value};`;
    }
    return `${pad}${sourceName ?? javaIdentifier(rawName)} = ${value};`;
  }

  private declareVariable(
    rawName: string,
    type: string,
    nextVersion = false,
  ): string {
    let version = this.variableCounters.get(rawName) ?? 0;
    if (nextVersion) version++;
    this.variableCounters.set(rawName, version);
    const base = javaIdentifier(rawName);
    const name = version === 0 ? base : `${base}_${version}`;
    this.aliases.set(rawName, name);
    this.variableTypes.set(rawName, type);
    return name;
  }

  private expressionType(expr: ExprNode | undefined): string | undefined {
    if (!expr) return undefined;
    const javaType = (expr as any).javaType;
    if (typeof javaType === "string" && javaType) {
      return javaSourceType(javaType);
    }
    if (expr.kind === AstKind.Call && (expr as CallExpr).allocationType) {
      return javaSourceType((expr as CallExpr).allocationType);
    }
    if (expr.kind === AstKind.Cast) {
      return javaSourceType((expr as CastExpr).toType?.name);
    }
    if (expr.kind === AstKind.Const) {
      const constant = expr as ConstExpr;
      if (typeof constant.value === "string") return "String";
      const annotated = (constant.typeInfo as any)?.name;
      if (annotated) return javaSourceType(annotated);
      return Number.isInteger(constant.value) ? "int" : "double";
    }
    const annotated = (expr.typeInfo as any)?.name;
    if (!annotated) return undefined;
    const type = javaSourceType(annotated);
    return type === "Object" && annotated !== "Object" ? undefined : type;
  }

  private generateJavaMethodCall(
    call: CallExpr,
    method: JavaMethodDescriptor,
  ): string {
    const kind = String(call.callKind || "").toLowerCase();
    const isConstructor = method.name === "<init>";
    const isStatic = kind.includes("static") ||
      (!kind && call.args.length === method.parameterTypes.length);
    const hasReceiver = !isStatic;
    const rawArgs = [...call.args];
    const receiver = hasReceiver ? rawArgs.shift() : undefined;
    const logicalArgs: ExprNode[] = [];
    for (const descriptor of method.parameterDescriptors) {
      const value = rawArgs.shift();
      if (value) logicalArgs.push(value);
      if (descriptor === "J" || descriptor === "D") rawArgs.shift();
    }
    logicalArgs.push(...rawArgs);
    const args = logicalArgs.map((arg) => this.generateExpression(arg)).join(
      ", ",
    );

    if (isConstructor) {
      const receiverText = receiver
        ? this.generateExpression(receiver)
        : undefined;
      if (receiverText === "this") {
        return method.owner === this.currentOwner
          ? `this(${args})`
          : `super(${args})`;
      }
      return `new ${method.owner}(${args})`;
    }
    const name = javaIdentifier(method.name);
    if (kind.includes("super")) return `super.${name}(${args})`;
    if (receiver) {
      return `${this.generateExpression(receiver)}.${name}(${args})`;
    }
    return `${method.owner}.${name}(${args})`;
  }

  private callableName(raw: string): string {
    let name = raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    if (!this.humanizeSymbols) return javaQualifiedName(name);
    const marker = name.lastIndexOf(".method.");
    if (marker >= 0) name = name.slice(marker + 8);
    return javaQualifiedName(name);
  }

  private symbolReference(raw: string): string {
    const alias = this.aliases.get(raw);
    if (alias) return alias;
    return javaQualifiedName(raw.replace(/^(?:sym\.)?(?:imp\.)?/, ""));
  }

  private assignmentValue(type: string, expr: ExprNode): string {
    if (
      type === "boolean" && expr.kind === AstKind.Const &&
      ((expr as ConstExpr).value === 0 || (expr as ConstExpr).value === 1)
    ) return (expr as ConstExpr).value === 1 ? "true" : "false";
    return this.generateExpression(expr);
  }

  private storeAddress(target: ExprNode): string | undefined {
    if (target.kind === AstKind.Deref) {
      return this.generateExpression((target as MemExpr).expr);
    }
    if (
      target.kind === AstKind.Unary &&
      String((target as UnaryExpr).op) === "*"
    ) return this.generateExpression((target as UnaryExpr).operand as ExprNode);
    return undefined;
  }

  private methodModifiers(
    rawName: string,
    isStatic: boolean,
    isConstructor: boolean,
  ): string {
    const modifiers: string[] = [];
    for (const access of ["public", "protected", "private"]) {
      if (this.hasFlag(rawName, access)) {
        modifiers.push(access);
        break;
      }
    }
    if (isStatic && !isConstructor) modifiers.push("static");
    if (this.hasFlag(rawName, "final") && !isConstructor) {
      modifiers.push("final");
    }
    if (this.hasFlag(rawName, "synchronized")) modifiers.push("synchronized");
    return modifiers.length > 0 ? modifiers.join(" ") + " " : "";
  }

  private hasFlag(name: string, flag: string): boolean {
    return new RegExp(`(?:^|\\.)${flag}(?:\\.|$)`).test(name);
  }

  private ownerFromFlag(raw: string): string {
    const marker = raw.lastIndexOf(".method.");
    if (marker < 0) return "Decompiled";
    const owner = raw.slice(0, marker).split(".").pop() || "Decompiled";
    return owner.replace(/^L/, "").replace(/_/g, ".");
  }

  private methodFromFlag(raw: string): string {
    const marker = raw.lastIndexOf(".method.");
    if (marker < 0) return raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    let name = raw.slice(marker + 8);
    const descriptor = name.search(/_(?:[ZBCSIJFDV]|L[A-Za-z0-9_$])/);
    if (descriptor >= 0) name = name.slice(0, descriptor);
    return name.replace(/^_init_$/, "constructor").replace(/_+$/, "");
  }

  private singleLineComment(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }

  private pad(indentLevel: number): string {
    return " ".repeat(indentLevel * this.indentSize);
  }
}
