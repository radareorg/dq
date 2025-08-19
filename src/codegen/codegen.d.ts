import {
  AstNode,
  ExprNode,
  FunctionNode,
  ProgramNode,
} from "../ast/HighLevelAst.js";
/**
 * Code generation context (optional settings for formatting)
 */
export interface CodeGenConfig {
  indentSize?: number;
  maxLineLength?: number;
  newline?: string;
}
/**
 * Pluggable code generator interface for transforming AST into source code.
 */
export interface CodeGenerator {
  /**
   * Configure generator (indentation, formatting options).
   */
  configure?(config: CodeGenConfig): void;
  /**
   * Generate code for a full program (optional entrypoint for multiple functions).
   * If not implemented, generateProgram may default to concatenating generateFunction.
   */
  generateProgram?(program: ProgramNode): string;
  /**
   * Generate code for a single function, including signature and body.
   */
  generateFunction(fn: FunctionNode): string;
  /**
   * Generate code for a block of statements at given indent level.
   */
  generateBlock?(block: AstNode, indentLevel: number): string;
  /**
   * Generate code for a single statement at given indent level.
   */
  generateStatement(stmt: AstNode, indentLevel: number): string;
  /**
   * Generate code for an expression at given indent level.
   */
  generateExpression(expr: ExprNode, indentLevel: number): string;
}
