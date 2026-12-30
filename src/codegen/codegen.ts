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
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ExprNode,
  FunctionNode,
} from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";

/** Masks/bit sets default to hex; explicit ahi presentation always wins. */
export function withBitwiseHexLiterals(node: BinaryExpr): BinaryExpr {
  if (node.op !== "&" && node.op !== "|") return node;
  const hexadecimal = (operand: ExprNode): ExprNode => {
    if (
      !(operand instanceof ConstExpr) || operand.integerFormat ||
      typeof operand.value === "string" ||
      exactInteger(operand.value) === undefined
    ) return operand;
    const bits = Math.min(
      node.integer?.bits ?? operand.integer?.bits ?? 64,
      64,
    );
    return Object.assign(
      new ConstExpr(operand.addrRange, operand.value, operand.typeInfo),
      operand,
      { integerFormat: { base: 16, bits, literal: true } },
    );
  };
  const left = hexadecimal(node.left), right = hexadecimal(node.right);
  if (left === node.left && right === node.right) return node;
  return Object.assign(
    new BinaryExpr(node.addrRange, node.op, left, right, node.typeInfo),
    node,
    { left, right },
  );
}

export interface RenderedSource {
  code: string;
  addrs?: Array<number | undefined>;
  /** Statement origins only, without display addresses for headers or braces. */
  statementAddrs?: Array<number | undefined>;
  /** Number of synthetic lines before the function, including the blank separator. */
  headerLines?: number;
}

/** Pluggable code generator interface for transforming AST into source code. */
export interface CodeGenerator {
  /** This renderer is preparing source for a compiler. */
  readonly recompile?: boolean;
  /** Default preamble policy, overridable for a single render. */
  includes?: boolean;
  /** Recover language-specific AST semantics before final inspection/rendering. */
  prepareFunction?(fn: FunctionNode): void;
  /** Optional file directives for the function just rendered, without trailing newlines. */
  generatePreamble?(fn: FunctionNode): string;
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
