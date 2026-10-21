import {
  AstNode,
  BlockNode,
  ExprNode,
  FunctionNode,
} from "../ast/HighLevelAST.ts";
import { CodeGenerator } from "./codegen.ts";
import { ASTValue, structuredAST } from "./StructuredAST.ts";

/** Both backends render the same document, including when used on subtrees. */
abstract class StructuredCodeGenerator implements CodeGenerator {
  protected abstract render(value: ASTValue): string;

  generateFunction(fn: FunctionNode): string {
    return this.render(structuredAST(fn));
  }
  generateBlock(block: BlockNode, _indentLevel = 0): string {
    return this.render(structuredAST(block));
  }
  generateStatement(stmt: AstNode, _indentLevel = 0): string {
    return this.render(structuredAST(stmt));
  }
  generateExpression(expr: ExprNode, _indentLevel = 0): string {
    return this.render(structuredAST(expr));
  }
}

export class JSONCodeGenerator extends StructuredCodeGenerator {
  protected render(value: ASTValue): string {
    return JSON.stringify(value, null, 2);
  }
}

/** Scheme strings use hex escapes with a terminator, rather than JSON's \u. */
function schemeString(value: string): string {
  return '"' + Array.from(value, (char) => {
    if (char === '"' || char === "\\") return "\\" + char;
    const code = char.codePointAt(0)!;
    return code < 32 || code >= 127 && code <= 159
      ? `\\x${code.toString(16)};`
      : char;
  }).join("") + '"';
}

export class SExpressionCodeGenerator extends StructuredCodeGenerator {
  protected render(value: ASTValue): string {
    return this.sexp(value, 0);
  }

  private sexp(value: ASTValue, indent: number): string {
    if (value === null) return "null";
    if (typeof value === "boolean") return value ? "#t" : "#f";
    if (typeof value === "string") return schemeString(value);
    if (typeof value === "number") return String(value);
    const pad = " ".repeat(indent + 2);
    if (Array.isArray(value)) {
      return value.length === 0
        ? "(list)"
        : `(list\n${
          value.map((item) => pad + this.sexp(item, indent + 2)).join("\n")
        })`;
    }
    const head = typeof value.kind === "string" ? value.kind : "record";
    const fields = Object.entries(value).filter(([key]) => key !== "kind");
    return `(${head}${
      fields.map(([key, item]) =>
        `\n${pad}(${key} ${this.sexp(item, indent + 2)})`
      ).join("")
    })`;
  }
}
