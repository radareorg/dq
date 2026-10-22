// src/codegen/codegen.ts
// -----------------------------------------------------------------------------
// Code generation interface: defines a pluggable backend for emitting source
// code from a high-level AST. Backends implement methods for programs,
// functions, blocks, statements, and expressions, allowing full control over
// formatting, indentation, and language-specific syntax.
// -----------------------------------------------------------------------------

import {
  AstKind,
  AstNode,
  BlockNode,
  ExprNode,
  FunctionNode,
} from "../ast/HighLevelAST.ts";

/**
 * Pluggable code generator interface for transforming AST into source code.
 */
export interface CodeGenerator {
  /** Recover language-specific AST semantics before final inspection/rendering. */
  prepareFunction?(fn: FunctionNode): void;
  /**
   * Generate code for a single function, including signature and body.
   */
  generateFunction(fn: FunctionNode): string;

  /**
   * Generate code for a block of statements at given indent level.
   */
  generateBlock(block: BlockNode, indentLevel: number): string;

  /**
   * Generate code for a single statement at given indent level.
   */
  generateStatement(stmt: AstNode, indentLevel: number): string;

  /**
   * Generate code for an expression at given indent level.
   */
  generateExpression(expr: ExprNode, indentLevel: number): string;
}

/** A call's target must remain a postfix/primary expression in every backend. */
export function renderCallCallee(
  callee: ExprNode,
  render: (node: ExprNode) => string,
): string {
  const text = render(callee);
  return [
      AstKind.VarRef,
      AstKind.MemberAccess,
      AstKind.ArrayAccess,
      AstKind.Call,
    ].includes(callee.kind)
    ? text
    : `(${text})`;
}
