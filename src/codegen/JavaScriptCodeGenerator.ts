// VM-neutral JavaScript backend. VM-specific bytecode semantics are lifted
// before this stage; the renderer only turns the shared high-level AST into
// syntactically valid JavaScript.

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
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { FunctionType } from "../ir/IRTypes.ts";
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
  "null",
  "this",
  "true",
  "undefined",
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
  private indentSize = 2;

  constructor(private humanizeSymbols = true) {}

  generateFunction(fn: FunctionNode): string {
    const signature = fn.signature as FunctionType;
    const parameters = signature.parameters.map((parameter) =>
      javascriptIdentifier(parameter.name)
    );
    let output = "";
    if (fn.annotation) output += `// ${fn.annotation}\n`;
    const isAsync = fn.isAsync || this.containsHelper(fn.body, "__await");
    const isGenerator = fn.isGenerator ||
      this.containsHelper(fn.body, "__yield");
    const asyncModifier = isAsync ? "async " : "";
    const generatorMarker = isGenerator ? "*" : "";
    output += `${asyncModifier}function${generatorMarker} ${
      this.declarationName(fn.name)
    }(${parameters.join(", ")}) {\n`;

    const registers = this.assignedRegisters(fn.body);
    for (const parameter of parameters) registers.delete(parameter);
    if (registers.size > 0) {
      output += `${" ".repeat(this.indentSize)}let ${
        [...registers].sort(registerOrder).join(", ")
      };\n`;
    }
    output += this.generateBlock(fn.body, 1);
    output += "}\n";
    return output;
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
        const initializer = declaration.initializer
          ? ` = ${this.generateExpression(declaration.initializer as ExprNode)}`
          : "";
        return `${pad}let ${
          javascriptIdentifier(declaration.name)
        }${initializer};`;
      }
      case AstKind.Return: {
        const statement = node as ReturnNode;
        return `${pad}return${
          statement.expr
            ? ` ${this.generateExpression(statement.expr as ExprNode)}`
            : ""
        };`;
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
      case AstKind.Break:
        return `${pad}break;`;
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
      case AstKind.Assignment: {
        const assignment = node as AssignmentNode;
        const target = assignment.target as ExprNode;
        const value = this.generateExpression(assignment.value as ExprNode);
        const address = this.storeAddress(target);
        return address === undefined
          ? `${pad}${this.generateExpression(target)} = ${value};`
          : `${pad}store(${address}, ${value});`;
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
    switch (node.kind) {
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
        return `(${unary.op}${this.generateExpression(unary.operand)})`;
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast:
        return this.generateExpression((node as CastExpr).expr as ExprNode);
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
    if (invocation.func === "__yield" && !invocation.callee) {
      return args ? `yield ${args}` : "yield";
    }
    if (invocation.func === "__await" && !invocation.callee) {
      return args ? `await ${args}` : "await undefined";
    }
    const callee = invocation.callee
      ? this.generateExpression(invocation.callee)
      : this.callableName(invocation.func);
    if (invocation.constructorCall) return `new ${callee}(${args})`;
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

  private storeAddress(target: ExprNode): string | undefined {
    if (target.kind === AstKind.Deref) {
      return this.generateExpression((target as any).expr as ExprNode);
    }
    if (
      target.kind === AstKind.Unary && String((target as UnaryExpr).op) === "*"
    ) {
      return this.generateExpression((target as UnaryExpr).operand);
    }
    return undefined;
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
    const visit = (node: AstNode): void => {
      if (node.kind === AstKind.Assignment) {
        const assignment = node as AssignmentNode;
        if (assignment.target.kind === AstKind.VarRef) {
          const name = (assignment.target as VarRefExpr).name;
          if (/^r\d+$/.test(name)) result.add(name);
        }
      } else if (node.kind === AstKind.VariableDecl) {
        declared.add(javascriptIdentifier((node as VariableDeclNode).name));
      } else if (node.kind === AstKind.Block) {
        for (const child of (node as BlockNode).statements) visit(child);
      } else if (node.kind === AstKind.If) {
        const conditional = node as IfNode;
        visit(conditional.thenBlock);
        if (conditional.elseBlock) visit(conditional.elseBlock);
      } else if (node.kind === AstKind.Loop) {
        visit((node as LoopNode).body);
      } else if (node.kind === AstKind.Switch) {
        for (const item of (node as SwitchNode).cases) visit(item.body);
      } else if (node.kind === AstKind.Try) {
        const statement = node as TryNode;
        visit(statement.tryBlock);
        if (statement.catchBlock) visit(statement.catchBlock);
        if (statement.finallyBlock) visit(statement.finallyBlock);
      }
    };
    visit(body);
    for (const name of declared) result.delete(name);
    return result;
  }

  private containsHelper(body: BlockNode, helper: string): boolean {
    let found = false;
    const visitExpression = (node: AstNode | undefined): void => {
      if (!node || found) return;
      if (
        node instanceof CallExpr && node.func === helper && !node.callee
      ) {
        found = true;
        return;
      }
      if (node instanceof CallExpr) {
        visitExpression(node.callee);
        visitExpression(node.receiver);
        for (const argument of node.args) visitExpression(argument);
      } else if (node instanceof UnaryExpr) {
        visitExpression(node.operand);
      } else if (node instanceof BinaryExpr) {
        visitExpression(node.left);
        visitExpression(node.right);
      } else if (node instanceof MemberAccessExpr) {
        visitExpression(node.object);
      } else if (node instanceof ArrayAccessExpr) {
        visitExpression(node.array);
        visitExpression(node.index);
      } else if (node instanceof CastExpr) {
        visitExpression(node.expr);
      } else if (node instanceof ConditionalExpr) {
        visitExpression(node.condition);
        visitExpression(node.whenTrue);
        visitExpression(node.whenFalse);
      }
    };
    const visit = (node: AstNode): void => {
      if (found) return;
      if (node.kind === AstKind.Block) {
        for (const child of (node as BlockNode).statements) visit(child);
      } else if (node.kind === AstKind.VariableDecl) {
        visitExpression((node as VariableDeclNode).initializer);
      } else if (node.kind === AstKind.Assignment) {
        const assignment = node as AssignmentNode;
        visitExpression(assignment.target);
        visitExpression(assignment.value);
      } else if (node.kind === AstKind.ExprStmt) {
        visitExpression((node as any).expr);
      } else if (node.kind === AstKind.Return) {
        visitExpression((node as ReturnNode).expr);
      } else if (node.kind === AstKind.Throw) {
        visitExpression((node as ThrowNode).expr);
      } else if (node.kind === AstKind.If) {
        const conditional = node as IfNode;
        visitExpression(conditional.condition);
        visit(conditional.thenBlock);
        if (conditional.elseBlock) visit(conditional.elseBlock);
      } else if (node.kind === AstKind.Loop) {
        const loop = node as LoopNode;
        visitExpression(loop.condition);
        visit(loop.body);
      } else if (node.kind === AstKind.Switch) {
        const statement = node as SwitchNode;
        visitExpression(statement.expr);
        for (const item of statement.cases) visit(item.body);
      } else if (node.kind === AstKind.Try) {
        const statement = node as TryNode;
        visit(statement.tryBlock);
        if (statement.catchBlock) visit(statement.catchBlock);
        if (statement.finallyBlock) visit(statement.finallyBlock);
      }
    };
    visit(body);
    return found;
  }
}

function registerOrder(left: string, right: string): number {
  return Number(left.slice(1)) - Number(right.slice(1));
}
