// Objective-C backend: inherit the complete C renderer and specialize only
// Objective-C runtime dispatch calls.

import { CallExpr } from "../ast/HighLevelAST.ts";
import {
  decodeObjectiveCMessage,
  objectiveCClassName,
  type ObjectiveCMessage,
} from "../objc/ObjectiveCMessage.ts";
import { CCodeGenerator } from "./CCodeGenerator.ts";

export class ObjectiveCCodeGenerator extends CCodeGenerator {
  protected override generateCallExpression(
    call: CallExpr,
    indentLevel: number,
  ): string {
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
