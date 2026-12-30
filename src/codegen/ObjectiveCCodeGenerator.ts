// Objective-C backend: inherit the complete C renderer and specialize only
// Objective-C runtime dispatch calls.

import {
  AstKind,
  AstNode,
  CallExpr,
  ConstExpr,
  nullishKind,
} from "../ast/HighLevelAST.ts";
import {
  decodeObjectiveCMessage,
  objectiveCClassName,
  type ObjectiveCMessage,
} from "../semantics/ObjectiveCMessage.ts";
import { CCodeGenerator } from "./CCodeGenerator.ts";

export class ObjectiveCCodeGenerator extends CCodeGenerator {
  override generatePreamble(): string {
    return "#import <Foundation/Foundation.h>\n" + super.generatePreamble();
  }

  public override generateExpression(
    node: AstNode,
    indentLevel: number,
  ): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "nil" : "__reflow_undefined";
    if (
      node.kind === AstKind.Const &&
      (node as ConstExpr).literalKind === "cfstring" &&
      typeof (node as ConstExpr).value === "string"
    ) {
      return `@${super.generateExpression(node, indentLevel)}`;
    }
    return super.generateExpression(node, indentLevel);
  }

  protected override generateCallExpression(
    call: CallExpr,
    indentLevel: number,
  ): string {
    if (call.callee) return super.generateCallExpression(call, indentLevel);
    const message = decodeObjectiveCMessage(call);
    if (!message?.complete) {
      return super.generateCallExpression(call, indentLevel);
    }
    return this.generateMessage(message, indentLevel);
  }

  private generateMessage(
    message: ObjectiveCMessage,
    indentLevel: number,
  ): string {
    const receiver = message.isSuper
      ? "super"
      : objectiveCClassName(message.receiver) ||
        this.generateExpression(message.receiver, indentLevel);
    if (message.args.length === 0) {
      return `[${receiver} ${message.selector}]`;
    }

    const pieces = message.args.map((arg, index) => {
      const label = message.selectorParts[index] || "";
      return `${label}:${this.generateExpression(arg, indentLevel)}`;
    });
    return `[${receiver} ${pieces.join(" ")}]`;
  }
}
