// src/codegen/PythonCodeGenerator.ts
// Minimal Python backend stub implementing CodeGenerator.
// Outputs a simple Python function signature and a placeholder body.

import { CodeGenerator } from "./codegen.js";
import { AstNode, ExprNode, FunctionNode } from "../ast/HighLevelAST.js";

export class PythonCodeGenerator implements CodeGenerator {
  generateFunction(fn: FunctionNode): string {
    const params = fn.signature.parameters.map(p => p.name).join(", ");
    let out = `def ${fn.name}(${params}):\n`;
    out += `    # TODO: Python backend not fully implemented\n`;
    out += `    pass\n`;
    return out;
  }

  generateStatement(stmt: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * 4);
    return `${pad}# stmt ${stmt.constructor.name}`;
  }

  generateExpression(expr: ExprNode, _indentLevel: number): string {
    // Minimal placeholder
    return "None";
  }
}
