// src/codegen/PythonCodeGenerator.ts
// Minimal Python backend stub implementing CodeGenerator.
// Outputs a simple Python function signature and a placeholder body.

import { CodeGenerator } from "./codegen.ts";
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
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";

export class PythonCodeGenerator implements CodeGenerator {
  private indent = 4;

  generateFunction(fn: FunctionNode): string {
    const params = fn.signature.parameters.map((p) => p.name).join(", ");
    let out = `def ${fn.name}(${params}):\n`;
    const body = this.generateBlock(fn.body, 1);
    if (body.trim().length === 0) {
      out += `${" ".repeat(this.indent)}pass\n`;
    } else {
      out += body;
    }
    return out;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    for (const stmt of block.statements) {
      out += this.generateStatement(stmt, indentLevel) + "\n";
    }
    return out;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indent);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const init = n.initializer
          ? this.generateExpression(n.initializer as ExprNode, indentLevel)
          : "None";
        return `${pad}${n.name} = ${init}`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        const expr = n.expr
          ? " " + this.generateExpression(n.expr as ExprNode, indentLevel)
          : "";
        return `${pad}return${expr}`;
      }
      case AstKind.Break:
        return `${pad}break`;
      case AstKind.Continue:
        return `${pad}continue`;
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${pad}# ${n.name}:`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        return `${pad}# goto ${n.label}`;
      }
      case AstKind.ExprStmt: {
        // ExprStmtNode wraps an expression
        // We can reconstruct by toString, but we want Python syntax
        // So we detect expression kind via (node as any).expr
        const exprNode = (node as any).expr as ExprNode;
        return `${pad}${this.generateExpression(exprNode, indentLevel)}`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        return `${pad}${
          this.generateExpression(n.target as ExprNode, indentLevel)
        } = ${this.generateExpression(n.value as ExprNode, indentLevel)}`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let str = `${pad}if ${
          this.generateExpression(n.condition as ExprNode, indentLevel)
        }:`;
        str += "\n" + this.generateBlock(n.thenBlock, indentLevel + 1);
        if (n.elseBlock) {
          str += `${pad}else:\n` +
            this.generateBlock(n.elseBlock, indentLevel + 1);
        }
        return str.replace(/\n$/, "");
      }
      case AstKind.Loop: {
        const n = node as LoopNode;
        switch (n.loopType) {
          case LoopType.While:
            return `${pad}while ${
              this.generateExpression(n.condition as ExprNode, indentLevel)
            }:\n${this.generateBlock(n.body, indentLevel + 1)}`.replace(
              /\n$/,
              "",
            );
          case LoopType.DoWhile:
            // emulate do-while with while True + break
            return `${pad}while True:\n${
              this.generateBlock(n.body, indentLevel + 1)
            }${" ".repeat((indentLevel + 1) * this.indent)}if not (${
              this.generateExpression(n.condition as ExprNode, indentLevel)
            }):\n${" ".repeat((indentLevel + 2) * this.indent)}break`;
          case LoopType.For: {
            // naive translation to while, if initializer/iter present
            const init = n.init
              ? this.generateStatement(n.init as AstNode, indentLevel) + "\n"
              : "";
            const cond = n.condition
              ? this.generateExpression(n.condition as ExprNode, indentLevel)
              : "True";
            const iter = n.iter
              ? this.generateStatement(n.iter as AstNode, indentLevel + 1) +
                "\n"
              : "";
            const body = this.generateBlock(n.body, indentLevel + 1) + iter;
            return `${init}${pad}while ${cond}:\n${body}`.replace(/\n$/, "");
          }
          case LoopType.ForIn:
            return `${pad}for ${
              this.generateExpression(
                n.iterationVariable as ExprNode,
                indentLevel,
              )
            } in ${
              this.generateExpression(n.iterable as ExprNode, indentLevel)
            }:\n${this.generateBlock(n.body, indentLevel + 1)}`.replace(
              /\n$/,
              "",
            );
        }
        break;
      }
      case AstKind.Switch: {
        // No direct switch in Python, approximate with if-elif chain comments
        const n = node as SwitchNode;
        const header = `${pad}# switch ${
          this.generateExpression(n.expr as ExprNode, indentLevel)
        }`;
        return header;
      }
      case AstKind.SwitchCase: {
        const c = node as SwitchCase;
        return `${pad}# case ${String(c.label)}`;
      }
      default:
        return `${pad}# [unsupported ${AstKind[node.kind]}]`;
    }
  }

  public generateExpression(node: ExprNode, indentLevel: number): string {
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") {
          // Use Python string literal via JSON string for simplicity
          try {
            return JSON.stringify(n.value);
          } catch {
            return `'${String(n.value).replace(/'/g, "\\'")}'`;
          }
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
          this.generateExpression(n.index, indentLevel)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        return `(${n.op}${
          this.generateExpression(n.operand as ExprNode, indentLevel)
        })`;
      }
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        return `(${
          this.generateExpression(n.left as ExprNode, indentLevel)
        } ${n.op} ${
          this.generateExpression(n.right as ExprNode, indentLevel)
        })`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        if (n.func === "printf") {
          // Map C printf to Python print
          const args = n.args.map((a) =>
            this.generateExpression(a, indentLevel)
          ).join(", ");
          return `print(${args})`;
        }
        const args = n.args.map((a) => this.generateExpression(a, indentLevel))
          .join(", ");
        return `${n.func}(${args})`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        // ignore casts in Python
        return this.generateExpression(n.expr as ExprNode, indentLevel);
      }
      case AstKind.Deref: {
        const obj = (node as any).expr as ExprNode;
        return `*(${this.generateExpression(obj, indentLevel)})`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        const c = this.generateExpression(n.condition, indentLevel);
        const t = this.generateExpression(n.whenTrue, indentLevel);
        const f = this.generateExpression(n.whenFalse, indentLevel);
        return `(${t} if ${c} else ${f})`;
      }
      default:
        return `None`;
    }
  }
}
