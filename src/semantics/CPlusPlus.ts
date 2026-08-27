// Source-level cleanup for Itanium/MSVC C++ runtime calls.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BlockNode,
  CallExpr,
  ExprNode,
  ExprStmtNode,
  IfNode,
  LoopNode,
  SwitchNode,
  ThrowNode,
  TryNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { CPlusPlusFunctionFact } from "./CPlusPlusTypes.ts";

export type CPlusPlusFunctionResolver = (
  addr: number | undefined,
  name: string,
) => CPlusPlusFunctionFact | undefined;

/** Fold ABI exception machinery only when the source operation is provable. */
export function recoverCPlusPlusRuntimeSemantics(
  body: BlockNode,
  resolve: CPlusPlusFunctionResolver,
): void {
  const visit = (statements: AstNode[]): void => {
    for (let index = 0; index < statements.length; index++) {
      const statement = statements[index];
      for (const child of childLists(statement)) visit(child);

      const call = expressionCall(statement);
      if (!call) continue;
      const runtime = normalizedRuntimeName(call.func);
      if (runtime === "__cxa_throw") {
        const constructorIndex = findExceptionConstructor(
          statements,
          index,
          resolve,
        );
        const previous = constructorIndex >= 0
          ? expressionCall(statements[constructorIndex])
          : null;
        const constructor = previous
          ? resolve(previous.targetAddr, previous.func)
          : undefined;
        const allocation = previous?.args[0]?.kind === AstKind.Call
          ? previous.args[0] as CallExpr
          : undefined;
        if (
          previous && constructor?.isConstructor && allocation &&
          normalizedRuntimeName(allocation.func) === "__cxa_allocate_exception"
        ) {
          const thrown = new CallExpr(
            previous.addrRange,
            constructor.owner || constructor.name,
            previous.args.slice(1),
          );
          thrown.targetAddr = previous.targetAddr;
          statements.splice(
            constructorIndex,
            index - constructorIndex + 1,
            new ThrowNode(
              [previous.addrRange[0], statement.addrRange[1]],
              thrown,
            ),
          );
          index = constructorIndex;
        } else {
          statements[index] = new ThrowNode(
            statement.addrRange,
            new VarRefExpr(statement.addrRange, "__unresolved_exception"),
          );
        }
      } else if (
        runtime === "__cxa_rethrow" || runtime === "__cxa_resume"
      ) {
        statements[index] = new ThrowNode(
          statement.addrRange,
          new VarRefExpr(statement.addrRange, "__current_exception"),
        );
      } else if (
        runtime === "__cxa_begin_catch" || runtime === "__cxa_end_catch" ||
        runtime === "__cxa_free_exception"
      ) {
        statements.splice(index--, 1);
      }
    }
  };
  visit(body.statements);
}

function findExceptionConstructor(
  statements: AstNode[],
  throwIndex: number,
  resolve: CPlusPlusFunctionResolver,
): number {
  const first = Math.max(0, throwIndex - 8);
  for (let index = throwIndex - 1; index >= first; index--) {
    const call = expressionCall(statements[index]);
    if (call) {
      const constructor = resolve(call.targetAddr, call.func);
      const allocation = call.args[0]?.kind === AstKind.Call
        ? call.args[0] as CallExpr
        : undefined;
      return constructor?.isConstructor && allocation &&
          normalizedRuntimeName(allocation.func) === "__cxa_allocate_exception"
        ? index
        : -1;
    }
    if (!isThrowAbiSetup(statements[index])) return -1;
  }
  return -1;
}

/** Register-only typeinfo/destructor argument setup immediately before throw. */
function isThrowAbiSetup(statement: AstNode): boolean {
  return statement.kind === AstKind.Assignment &&
    (statement as AssignmentNode).target.kind === AstKind.VarRef &&
    !containsCall((statement as AssignmentNode).value);
}

function containsCall(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (node.kind === AstKind.Call) return true;
  if (node.kind === AstKind.Binary) {
    return containsCall((node as any).left) ||
      containsCall((node as any).right);
  }
  if (node.kind === AstKind.Unary) return containsCall((node as any).operand);
  if (node.kind === AstKind.Cast || node.kind === AstKind.Deref) {
    return containsCall((node as any).expr);
  }
  return false;
}

function normalizedRuntimeName(name: string): string {
  return name.replace(/^(?:sym\.imp\.|sym\.|imp\.)/, "");
}

function expressionCall(statement: AstNode): CallExpr | null {
  if (statement.kind !== AstKind.ExprStmt) return null;
  const expression = (statement as ExprStmtNode).expr;
  return expression.kind === AstKind.Call ? expression as CallExpr : null;
}

function childLists(node: AstNode): AstNode[][] {
  switch (node.kind) {
    case AstKind.Block:
      return [(node as BlockNode).statements];
    case AstKind.If: {
      const branch = node as IfNode;
      return [
        branch.thenBlock.statements,
        ...(branch.elseBlock ? [branch.elseBlock.statements] : []),
      ];
    }
    case AstKind.Loop:
      return [(node as LoopNode).body.statements];
    case AstKind.Switch:
      return (node as SwitchNode).cases.map((item) => item.body.statements);
    case AstKind.Try: {
      const region = node as TryNode;
      return [
        region.tryBlock.statements,
        ...(region.catchBlock ? [region.catchBlock.statements] : []),
        ...(region.finallyBlock ? [region.finallyBlock.statements] : []),
      ];
    }
    default:
      return [];
  }
}
