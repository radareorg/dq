// Lower shared Objective-C runtime messages into a Swift call model.
// This module owns inter-language semantics; the Swift generator only owns
// source spelling and indentation.

import { CallExpr, ExprNode } from "../ast/HighLevelAST.ts";
import {
  decodeObjectiveCMessage,
  objectiveCClassName,
} from "./ObjectiveCMessage.ts";

export type SwiftCallReceiver =
  | { kind: "super" }
  | { kind: "named"; name: string }
  | { kind: "expression"; value: ExprNode };

export interface SwiftCallArgument {
  label?: string;
  value: ExprNode;
}

export interface SwiftMemberCall {
  receiver: SwiftCallReceiver;
  member: string;
  arguments: SwiftCallArgument[];
}

/**
 * Convert a complete Objective-C dispatch into Swift's member-call model.
 * Incomplete calls stay undefined so the renderer can preserve the raw call.
 */
export function lowerObjectiveCMessageToSwift(
  call: CallExpr,
): SwiftMemberCall | undefined {
  const message = decodeObjectiveCMessage(call);
  if (!message?.complete) return undefined;

  const className = objectiveCClassName(message.receiver);
  const receiver: SwiftCallReceiver = message.isSuper
    ? { kind: "super" }
    : className
    ? { kind: "named", name: className }
    : { kind: "expression", value: message.receiver };

  return {
    receiver,
    member: message.selectorParts[0],
    arguments: message.args.map((value, index) => ({
      label: index === 0 ? undefined : message.selectorParts[index],
      value,
    })),
  };
}
