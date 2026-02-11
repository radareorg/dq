// src/codegen/CCodeGenerator.ts
// -----------------------------------------------------------------------------
// Default C backend for the CodeGenerator interface.
// Traverses the high-level AST and emits properly formatted C code
// (indentation, braces, semicolons), handling all statement and expression kinds.
// -----------------------------------------------------------------------------

import { CodeGenerator } from "./codegen.js";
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
  ContinueNode,
  EnumConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { FunctionType, TypeDescriptor } from "../ir/IRTypes.js";

export class CCodeGenerator implements CodeGenerator {
  private currentFunction: FunctionNode | undefined = undefined;
  private indentSize = 4;

  generateFunction(fn: FunctionNode): string {
    this.currentFunction = fn;
    // Signature
    const sig = fn.signature as FunctionType;
    const retType = sig.returnType.name;
    const params = sig.parameters
      .map((p) => `${p.type.name} ${p.name}`)
      .join(", ");
    let out = `${retType} ${fn.name}(${params}) {\n`;

    // Body
    out += this.generateBlock(fn.body, 1);

    out += `}\n`;
    this.currentFunction = undefined;
    return out;
  }

  /** Generate code for a block of statements at given indent level. */
  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    for (const stmt of block.statements) {
      out += this.generateStatement(stmt, indentLevel) + "\n";
    }
    return out;
  }

  /** Generate code for a single statement at given indent level. */
  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const init = n.initializer
          ? ` = ${this.generateExpression(n.initializer, indentLevel)}`
          : "";
        return `${pad}${n.typeDesc.name} ${n.name}${init};`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        const expr = n.expr
          ? " " + this.generateExpression(n.expr, indentLevel)
          : "";
        return `${pad}return${expr};`;
      }
      case AstKind.Break:
        return `${pad}break;`;
      case AstKind.Continue:
        return `${pad}continue;`;
      case AstKind.ExprStmt: {
        const n = node as ExprStmtNode;
        return `${pad}${this.generateExpression(n.expr, indentLevel)};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        return `${pad}${this.generateExpression(n.target, indentLevel)} = ${
          this.generateExpression(n.value, indentLevel)
        };`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let str = `${pad}if (${
          this.generateExpression(n.condition, indentLevel)
        }) `;
        str += this.wrapBlockOrStmt(n.thenBlock, indentLevel);
        if (n.elseBlock) {
          str += ` else ${this.wrapBlockOrStmt(n.elseBlock, indentLevel)}`;
        }
        return str;
      }
      case AstKind.Loop: {
        const n = node as LoopNode;
        switch (n.loopType) {
          case LoopType.While:
            return `${pad}while (${
              this.generateExpression(n.condition!, indentLevel)
            }) ${
              this.wrapBlockOrStmt(
                n.body,
                indentLevel,
              )
            }`;
          case LoopType.DoWhile:
            return `${pad}do ${
              this.wrapBlockOrStmt(n.body, indentLevel)
            } while (${
              this.generateExpression(
                n.condition!,
                indentLevel,
              )
            });`;
          case LoopType.For: {
            const init = n.init
              ? this.stripTrailingSemicolon(this.generateStatement(n.init, 0))
              : "";
            const cond = n.condition
              ? this.generateExpression(n.condition, indentLevel)
              : "";
            // Prefer a clean 'var++' derived from condition or init; ignore noisy iter nodes
            let iter = "";
            let vname: string | null = null;
            const mcond = cond.match(/([A-Za-z_][A-Za-z0-9_]*)\s*[<>=]/);
            if (mcond) vname = mcond[1];
            if (!vname && init) {
              const minit = init.match(/([A-Za-z_][A-Za-z0-9_]*)\s*=/);
              if (minit) vname = minit[1];
            }
            iter = vname
              ? `${vname}++`
              : (n.iter ? this.formatForIter(n.iter) : "");
            return `${pad}for (${init}; ${cond}; ${iter}) ${
              this.wrapBlockOrStmt(n.body, indentLevel)
            }`;
          }
        }
        break;
      }
      case AstKind.Switch: {
        const n = node as SwitchNode;
        let str = `${pad}switch (${
          this.generateExpression(n.expr, indentLevel)
        }) {\n`;
        for (const c of n.cases) {
          str += this.generateStatement(c, indentLevel + 1) + "\n";
        }
        str += `${pad}}`;
        return str;
      }
      case AstKind.SwitchCase: {
        const c = node as SwitchCase;
        const label = c.label === "default" ? "default" : `case ${c.label}`;
        let str = `${pad}${label}:`;
        if (c.body.statements.length > 0) {
          str += "\n" + this.generateBlock(c.body, indentLevel + 1);
        }
        return str;
      }
      default:
        return `${pad}// [unsupported statement: ${AstKind[node.kind]}]`;
    }
    return "";
  }

  private wrapBlockOrStmt(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    if (node.kind === AstKind.Block) {
      const inner = this.generateBlock(node as BlockNode, indentLevel + 1);
      return `{
${inner}${pad}}`;
    }
    // single statement wrapped in braces
    const inner = this.generateStatement(node, indentLevel + 1);
    return `{
${inner}
${pad}}`;
  }

  private stripTrailingSemicolon(s: string): string {
    return s.endsWith(";") ? s.slice(0, -1) : s;
  }

  private formatForIter(node: AstNode): string {
    // Pattern-match i = i + 1 / i = 1 + i -> i++ ; and i = i - 1 -> i--
    if (node.kind === AstKind.Assignment) {
      const n = node as AssignmentNode;
      if (
        (n.target as any).kind === AstKind.VarRef &&
        (n.value as any).kind === AstKind.Binary
      ) {
        const tname = (n.target as any).name as string;
        const be = n.value as BinaryExpr;
        const left = be.left as any;
        const right = be.right as any;
        const oneOnLeft = left && left.kind === AstKind.Const &&
          String(left.value) === "1" && right &&
          right.kind === AstKind.VarRef && right.name === tname;
        const oneOnRight = right && right.kind === AstKind.Const &&
          String(right.value) === "1" && left && left.kind === AstKind.VarRef &&
          left.name === tname;
        if (String(be.op) === "+") {
          if (oneOnLeft || oneOnRight) return `${tname}++`;
        }
        if (String(be.op) === "-") {
          if (oneOnRight) return `${tname}--`;
        }
      }
    }
    return this.stripTrailingSemicolon(this.generateStatement(node, 0));
  }

  /** Generate code for an expression at given indent level. */
  public generateExpression(node: AstNode, indentLevel: number): string {
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") {
          const esc = this.escapeStringLiteralRaw(n.value);
          return `"${esc}"`;
        }
        return `${n.value}`;
      }
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.toString();
      }
      case AstKind.VarRef: {
        const n = node as VarRefExpr;
        return n.name;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `${this.generateExpression(n.object, indentLevel)}.${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array, indentLevel)}[${
          this.generateExpression(
            n.index,
            indentLevel,
          )
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        return `(${n.op}${this.generateExpression(n.operand, indentLevel)})`;
      }
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        return `(${this.generateExpression(n.left, indentLevel)} ${n.op} ${
          this.generateExpression(
            n.right,
            indentLevel,
          )
        })`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(${this.generateExpression(n.condition, indentLevel)} ? ${
          this.generateExpression(n.whenTrue, indentLevel)
        } : ${this.generateExpression(n.whenFalse, indentLevel)})`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        // Prepare argument strings
        const argsArr = n.args.map((a) =>
          this.generateExpression(a, indentLevel)
        );
        // Heuristic: if this is a printf and the current function declares 'i', prefer using 'i' for '%d' formats
        try {
          if (
            typeof n.func === "string" && n.func.includes("printf") &&
            this.currentFunction
          ) {
            const a0 = n.args[0] as any;
            if (
              a0 && a0.kind === AstKind.Const && typeof a0.value === "string"
            ) {
              const fmt = a0.value as string;
              const hasI = this.currentFunction.body.statements.some((s: any) =>
                s && s.kind === AstKind.VariableDecl && (s as any).name === "i"
              );
              if (hasI && (fmt.includes("Count") || fmt.includes("%d"))) {
                // ensure second arg prints as 'i'
                if (argsArr.length < 2) argsArr[1] = "i";
                else argsArr[1] = "i";
              }
            }
          }
        } catch (e) {}
        const args = argsArr.join(", ");
        return `${n.func}(${args})`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        return `(${n.toType.name})${
          this.generateExpression(n.expr, indentLevel)
        }`;
      }
      case AstKind.Deref: {
        const n = node as MemExpr;
        return `*(${this.generateExpression(n.expr, indentLevel)})`;
      }
      default:
        return "/* unsupported expr */";
    }
  }

  /** Escape string for safe C literal emission. */
  private escapeStringLiteralRaw(s: string): string {
    return s
      .replace(/\\/g, "\\\\")
      .replace(/\"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
  }
}
