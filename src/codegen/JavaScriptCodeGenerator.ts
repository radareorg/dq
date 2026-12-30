// VM-neutral JavaScript backend. VM-specific bytecode semantics are lifted
// before this stage; the renderer only turns the shared high-level AST into
// JavaScript or TypeScript.

import { isComparisonOperator } from "../ast/Condition.ts";
import { renderBoolean } from "./BooleanLiterals.ts";
import {
  typescriptBindings,
  typescriptResult,
  typescriptType,
  wrappedResult,
} from "./TypeScriptTypes.ts";
import { CodeGenerator, renderCallCallee } from "./codegen.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  nullishKind,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  TupleAssignmentNode,
  TupleExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  someAst,
  storeAddressExpression,
  walkAst,
} from "../ast/AstTraversal.ts";
import { humanizeSymbolName } from "../utils/SymbolName.ts";

const RESERVED = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const EXPRESSION_KEYWORDS = new Set([
  "false",
  "globalThis",
  "this",
  "true",
  "arguments",
  "new.target",
]);

export function javascriptIdentifier(name: string): string {
  let result = String(name || "value")
    .replace(/^sym\./, "")
    .replace(/_0x[0-9a-f]+$/i, "")
    .replace(/[^$\w]/g, "_");
  if (!/^[$A-Z_a-z]/.test(result)) result = `_${result}`;
  if (RESERVED.has(result)) result += "_";
  return result || "value";
}

export class JavaScriptCodeGenerator implements CodeGenerator {
  private returnIsBool = false;
  private bindings?: Map<string, string>;
  private indentSize = 2;

  constructor(
    private humanizeSymbols = true,
    private dialect: "js" | "ts" = "js",
  ) {}

  generateFunction(fn: FunctionNode): string {
    const signature = fn.signature;
    this.bindings = this.dialect === "ts" ? typescriptBindings(fn) : undefined;
    const names = signature.parameters.map((parameter) =>
      javascriptIdentifier(parameter.name)
    );
    const parameters = this.dialect === "ts"
      ? signature.parameters.map((p, i) =>
        `${names[i]}: ${typescriptType(p.type)}`
      )
      : names;
    let output = "";
    if (fn.annotation) output += `// ${fn.annotation}\n`;
    const isAsync = fn.isAsync || this.containsHelper(fn.body, "__await");
    const isGenerator = fn.isGenerator ||
      this.containsHelper(fn.body, "__yield");
    const asyncModifier = isAsync ? "async " : "";
    const generatorMarker = isGenerator ? "*" : "";
    const returnType = this.dialect === "ts" ? typescriptResult(fn) : undefined;
    const result = returnType
      ? ": " + wrappedResult(returnType, isAsync, isGenerator)
      : "";
    output += `${asyncModifier}function${generatorMarker} ${
      this.declarationName(fn.name)
    }(${parameters.join(", ")})${result} {\n`;

    const registers = this.assignedRegisters(fn.body);
    for (const name of names) registers.delete(name);
    if (registers.size > 0) {
      output += `${" ".repeat(this.indentSize)}let ${
        [...registers].sort(registerOrder).map((name) => this.binding(name))
          .join(", ")
      };\n`;
    }
    this.returnIsBool = returnType
      ? returnType === "boolean"
      : ["bool", "boolean", "int1_t"].includes(signature.returnType.name);
    output += this.generateBlock(fn.body, 1);
    this.returnIsBool = false;
    this.bindings = undefined;
    output += "}\n";
    return output;
  }

  private binding(name: string, declared?: string): string {
    const type = this.bindings?.get(name) ?? declared;
    return javascriptIdentifier(name) + (type ? ": " + type : "");
  }

  generateBlock(block: BlockNode, indentLevel: number): string {
    return block.statements.map((statement) =>
      this.generateStatement(statement, indentLevel)
    ).join("\n") + (block.statements.length > 0 ? "\n" : "");
  }

  generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const declaration = node as VariableDeclNode;
        const typed = this.dialect === "ts";
        const binding =
          typed && declaration.immutable && declaration.initializer
            ? "const"
            : "let";
        const type = this.bindings?.get(declaration.name) ??
          (typed && !declaration.weakType
            ? typescriptType(declaration.typeInfo)
            : undefined);
        const initializer = declaration.initializer
          ? ` = ${
            this.generateValue(
              declaration.initializer as ExprNode,
              type === "boolean",
            )
          }`
          : "";
        return `${pad}${binding} ${
          this.binding(declaration.name, type)
        }${initializer};`;
      }
      case AstKind.Return: {
        const expr = (node as ReturnNode).expr as ExprNode | undefined;
        if (!expr) return pad + "return;";
        return `${pad}return ${this.generateValue(expr, this.returnIsBool)};`;
      }
      case AstKind.Throw: {
        const statement = node as ThrowNode;
        return `${pad}throw ${
          this.generateExpression(statement.expr as ExprNode)
        };`;
      }
      case AstKind.Try: {
        const statement = node as TryNode;
        let output = `${pad}try {\n${
          this.generateBlock(statement.tryBlock, indentLevel + 1)
        }${pad}}`;
        if (statement.catchBlock) {
          output += ` catch (${
            javascriptIdentifier(statement.catchVariable || "error")
          }) {\n${
            this.generateBlock(statement.catchBlock, indentLevel + 1)
          }${pad}}`;
        }
        if (statement.finallyBlock) {
          output += ` finally {\n${
            this.generateBlock(statement.finallyBlock, indentLevel + 1)
          }${pad}}`;
        }
        return output;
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
        const label = node as LabelNode;
        return `${pad}// ${javascriptIdentifier(label.name)}:`;
      }
      case AstKind.Goto: {
        const jump = node as GotoNode;
        return `${pad}// goto ${javascriptIdentifier(jump.label)};`;
      }
      case AstKind.ExprStmt:
        return `${pad}${this.generateExpression((node as any).expr)};`;
      case AstKind.TupleAssignment: {
        if (this.dialect === "js") {
          return `${pad}// unsupported TupleAssignment`;
        }
        const { targets, value } = node as TupleAssignmentNode;
        const names = targets.map((target) => this.generateExpression(target));
        return `${pad}[${names.join(", ")}] = ${
          this.generateExpression(value)
        };`;
      }
      case AstKind.Assignment: {
        const assignment = node as AssignmentNode;
        const target = assignment.target as ExprNode;
        const value = this.generateValue(
          assignment.value as ExprNode,
          this.dialect === "ts" &&
            !(target instanceof VarRefExpr &&
              this.bindings?.has(target.name)) &&
            !!target.typeInfo &&
            typescriptType(target.typeInfo) === "boolean",
        );
        const address = storeAddressExpression(target);
        return address === undefined
          ? `${pad}${this.generateExpression(target)} = ${value};`
          : `${pad}store(${this.generateExpression(address)}, ${value});`;
      }
      case AstKind.If: {
        const statement = node as IfNode;
        let output = `${pad}if (${
          this.generateExpression(statement.condition as ExprNode)
        }) {\n${
          this.generateBlock(statement.thenBlock, indentLevel + 1)
        }${pad}}`;
        if (statement.elseBlock) {
          output += ` else {\n${
            this.generateBlock(statement.elseBlock, indentLevel + 1)
          }${pad}}`;
        }
        return output;
      }
      case AstKind.Loop:
        return this.generateLoop(node as LoopNode, indentLevel);
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      default:
        return `${pad}// unsupported ${AstKind[node.kind]}`;
    }
  }

  generateExpression(node: ExprNode): string {
    const literal = nullishKind(node);
    if (literal) return literal;
    switch (node.kind) {
      case AstKind.Tuple:
        if (this.dialect === "ts") {
          return "[" + (node as TupleExpr).values.map((value) =>
            this.generateExpression(value)
          ).join(", ") + "]";
        }
        return node.toString();
      case AstKind.Const:
        return this.generateConstant(node as ConstExpr);
      case AstKind.EnumConst:
        return javascriptIdentifier(node.toString());
      case AstKind.VarRef:
        return this.variableName((node as VarRefExpr).name);
      case AstKind.MemberAccess: {
        const access = node as MemberAccessExpr;
        return `${this.generateExpression(access.object)}.${access.member}`;
      }
      case AstKind.ArrayAccess: {
        const access = node as ArrayAccessExpr;
        return `${this.generateExpression(access.array)}[${
          this.generateExpression(access.index)
        }]`;
      }
      case AstKind.Unary: {
        const unary = node as UnaryExpr;
        if (String(unary.op) === "*") return this.renderLoad(unary.operand);
        const operand = this.generateExpression(unary.operand);
        if (this.dialect === "ts") {
          switch (unary.op) {
            case "&":
              return `addressOf(${operand})`;
            case "bswap":
            case "bitreverse":
            case "popcnt":
              return `__${unary.op}(${operand})`;
          }
        }
        return `(${unary.op}${operand})`;
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast: {
        const cast = node as CastExpr;
        const value = this.generateExpression(cast.expr);
        if (this.dialect === "js" || cast.registerTruncation || cast.safeCast) {
          return value;
        }
        const type = typescriptType(cast.toType);
        if (type === "boolean") return `!!(${value})`;
        if (type === "void") return `void (${value})`;
        return type === "unknown" ? value : `(${value} as ${type})`;
      }
      case AstKind.Deref:
        return this.renderLoad((node as any).expr as ExprNode);
      case AstKind.Conditional: {
        const conditional = node as ConditionalExpr;
        return `(${this.generateExpression(conditional.condition)} ? ${
          this.generateExpression(conditional.whenTrue)
        } : ${this.generateExpression(conditional.whenFalse)})`;
      }
      default:
        return node.toString();
    }
  }

  private generateValue(expr: ExprNode, asBoolean: boolean): string {
    if (
      asBoolean && !nullishKind(expr) &&
      !(expr instanceof CallExpr && expr.callKind === "unknown-value")
    ) {
      // Logical operands can produce non-boolean values in JavaScript.
      const bit = renderBoolean(
        expr,
        (v) => `!!(${this.generateExpression(v)})`,
      );
      if (bit !== undefined) return bit;
      if (
        this.dialect === "ts" &&
        !(expr instanceof BinaryExpr && isComparisonOperator(expr.op)) &&
        !(expr instanceof VarRefExpr && expr.typeInfo &&
          typescriptType(expr.typeInfo) === "boolean")
      ) {
        return `!!(${this.generateExpression(expr)})`;
      }
    }
    return this.generateExpression(expr);
  }

  private generateLoop(loop: LoopNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    if (
      loop.loopType === LoopType.ForIn && loop.iterationVariable &&
      loop.iterable
    ) {
      return `${pad}for (const ${
        this.generateExpression(loop.iterationVariable)
      } in ${this.generateExpression(loop.iterable)}) {\n${
        this.generateBlock(loop.body, indentLevel + 1)
      }${pad}}`;
    }
    if (loop.loopType === LoopType.DoWhile) {
      return `${pad}do {\n${
        this.generateBlock(loop.body, indentLevel + 1)
      }${pad}} while (${
        loop.condition
          ? this.generateExpression(loop.condition as ExprNode)
          : "true"
      });`;
    }
    if (loop.loopType === LoopType.For) {
      const init = this.generateForClause(loop.init);
      const condition = loop.condition
        ? this.generateExpression(loop.condition as ExprNode)
        : "";
      const iteration = this.generateForClause(loop.iter);
      return `${pad}for (${init}; ${condition}; ${iteration}) {\n${
        this.generateBlock(loop.body, indentLevel + 1)
      }${pad}}`;
    }
    return `${pad}while (${
      loop.condition
        ? this.generateExpression(loop.condition as ExprNode)
        : "true"
    }) {\n${this.generateBlock(loop.body, indentLevel + 1)}${pad}}`;
  }

  /** Render one or more simple statements inside a JavaScript for clause. */
  private generateForClause(node: AstNode | undefined): string {
    if (!node) return "";
    if (node instanceof BlockNode) {
      return node.statements.map((statement) =>
        this.generateForClause(statement)
      ).filter(Boolean).join(", ");
    }
    const rendered = this.generateStatement(node, 0).trim().replace(/;$/, "");
    // A line comment would consume the remainder of the for header and make
    // otherwise useful output invalid JavaScript. Keep an explicit, parseable
    // placeholder for non-expression statements.
    return rendered.startsWith("//") || rendered.includes("\n")
      ? `void 0 /* unsupported ${AstKind[node.kind]} */`
      : rendered;
  }

  private generateSwitch(statement: SwitchNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    let output = `${pad}switch (${
      this.generateExpression(statement.expr as ExprNode)
    }) {\n`;
    for (const item of statement.cases) {
      output += this.generateCase(item, indentLevel + 1);
    }
    return `${output}${pad}}`;
  }

  private generateCase(item: SwitchCase, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    const label = item.label === "default"
      ? "default"
      : `case ${
        typeof item.label === "string" ? JSON.stringify(item.label) : item.label
      }`;
    return `${pad}${label}:\n${this.generateBlock(item.body, indentLevel + 1)}`;
  }

  private generateCall(invocation: CallExpr): string {
    const args = invocation.args.map((argument) =>
      this.generateExpression(argument)
    ).join(", ");
    if (invocation.callKind === "unknown-value") {
      return "__reflow_unknown_value(" + args + ")";
    }
    if (invocation.func === "__yield" && !invocation.callee) {
      return args ? `yield ${args}` : "yield";
    }
    if (invocation.func === "__await" && !invocation.callee) {
      return args ? `await ${args}` : "await undefined";
    }
    const callee = invocation.callee
      ? renderCallCallee(
        invocation.callee,
        (callee) => this.generateExpression(callee),
      )
      : this.callableName(invocation.func);
    if (invocation.constructorCall) {
      // `new factory()(args)` constructs factory before calling its result.
      // Expression callees select the constructor value first instead.
      const target = invocation.callee?.kind !== AstKind.VarRef &&
          invocation.callee
        ? `(${callee})`
        : callee;
      return `new ${target}(${args})`;
    }
    if (invocation.receiver) {
      const receiver = this.generateExpression(invocation.receiver);
      if (this.isDirectReceiverCall(invocation.callee, receiver)) {
        return `${callee}(${args})`;
      }
      return `${callee}.call(${receiver}${args ? `, ${args}` : ""})`;
    }
    return `${callee}(${args})`;
  }

  private isDirectReceiverCall(
    callee: ExprNode | undefined,
    receiver: string,
  ): boolean {
    if (callee instanceof MemberAccessExpr) {
      return this.generateExpression(callee.object) === receiver;
    }
    if (callee instanceof ArrayAccessExpr) {
      return this.generateExpression(callee.array) === receiver;
    }
    return false;
  }

  private generateBinary(binary: BinaryExpr): string {
    const left = this.generateExpression(binary.left as ExprNode);
    const right = this.generateExpression(binary.right as ExprNode);
    switch (String(binary.op)) {
      case "~/":
        return `Math.trunc(${left} / ${right})`;
      case "~%":
        return `(${left} % ${right})`;
      case "asr":
        return `(${left} >> ${right})`;
      case "rol":
        return `__rotl(${left}, ${right})`;
      case "ror":
        return `__rotr(${left}, ${right})`;
      case "signext":
        return left;
      default:
        if (
          this.dialect === "ts" && (binary.op === "ctz" || binary.op === "clz")
        ) {
          return `__${binary.op}(${left}, ${right})`;
        }
        return `(${left} ${binary.op} ${right})`;
    }
  }

  private generateConstant(constant: ConstExpr): string {
    if (typeof constant.value === "string") {
      return JSON.stringify(constant.value);
    }
    if (Number.isNaN(constant.value)) return "NaN";
    if (constant.value === Infinity) return "Infinity";
    if (constant.value === -Infinity) return "-Infinity";
    return String(constant.value);
  }

  private renderLoad(address: ExprNode): string {
    return `load(${this.generateExpression(address)})`;
  }

  private declarationName(name: string): string {
    return javascriptIdentifier(this.symbolName(name).replace(/\./g, "_"));
  }

  private callableName(name: string): string {
    const symbol = this.symbolName(name);
    const parts = symbol.split(".");
    if (
      parts.every((part) =>
        /^[$A-Z_a-z][$\w]*$/.test(part) && !RESERVED.has(part)
      )
    ) {
      return symbol;
    }
    return javascriptIdentifier(symbol);
  }

  private variableName(name: string): string {
    if (EXPRESSION_KEYWORDS.has(name)) return name;
    if (/^[$A-Z_a-z][$\w]*$/.test(name) && !RESERVED.has(name)) return name;
    return this.callableName(name);
  }

  private symbolName(name: string): string {
    const humanized = this.humanizeSymbols ? humanizeSymbolName(name) : name;
    return humanized
      .replace(/^(?:sym|method|fcn)\./, "")
      .replace(/_0x[0-9a-f]+$/i, "");
  }

  private assignedRegisters(body: BlockNode): Set<string> {
    const result = new Set<string>();
    const declared = new Set<string>();
    const record = (target: AstNode) => {
      if (target instanceof VarRefExpr && /^r\d+$/.test(target.name)) {
        result.add(target.name);
      }
    };
    walkAst(body, (node) => {
      if (node instanceof AssignmentNode) {
        record(node.target);
      } else if (this.dialect === "ts" && node instanceof TupleAssignmentNode) {
        node.targets.forEach(record);
      } else if (node instanceof VariableDeclNode) {
        declared.add(javascriptIdentifier(node.name));
      }
    });
    for (const name of declared) result.delete(name);
    return result;
  }

  private containsHelper(body: BlockNode, helper: string): boolean {
    return someAst(
      body,
      (node) =>
        node instanceof CallExpr && node.func === helper && !node.callee,
    );
  }
}

function registerOrder(left: string, right: string): number {
  return Number(left.slice(1)) - Number(right.slice(1));
}
