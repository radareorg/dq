// Lower shared Objective-C runtime messages into a Swift call model.
// This module owns inter-language semantics; the Swift generator only owns
// source spelling and indentation.

import {
  CallExpr,
  ExprNode,
  ExprStmtNode,
  type FunctionNode,
  ReturnNode,
} from "../ast/HighLevelAST.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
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

/** A nonfailable class initializer that only delegates has no explicit
 * return value. The Swift symbol supplies arity, not the accessor's x0. */
export function recoverSwiftSuperInitializer(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
): void {
  if (
    info.kind !== "init" || !info.owner || info.ownerKind !== "Class" ||
    info.resultNominal?.name !== info.owner || info.params.length ||
    info.isAsync || info.throws || info.isStatic ||
    (info.wrappers.length && info.wrappers.join() !== "ObjCAttribute") ||
    fn.body.statements.length !== 1
  ) return;
  const ret = fn.body.statements[0];
  if (
    !(ret instanceof ReturnNode) || !(ret.expr instanceof CallExpr) ||
    ret.expr.unresolvedObjectiveC !== false
  ) return;
  const send = decodeObjectiveCMessage(ret.expr);
  if (!send?.complete || !send.isSuper || send.selector !== "init") return;
  fn.swiftSuperInitializer = info.owner;
  fn.signature.parameters = [];
  fn.body.statements = [new ExprStmtNode(ret.addrRange, ret.expr)];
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
