import { type AstNode, CallExpr, ExprStmtNode } from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  forEachStatementList,
} from "../ast/AstTraversal.ts";
import { isObjectiveCARCNoiseCall } from "./ObjectiveCRuntime.ts";
import { isSwiftRuntimeNoiseCall } from "./SwiftRuntime.ts";

/** Elide only standalone runtime calls after all consumers are known.
 * A producer can supply the result register to a later statement. */
export function removeRuntimeNoiseCalls(stmts: AstNode[]): void {
  forEachStatementList(stmts, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const stmt = list[i];
      if (!(stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr)) {
        continue;
      }
      const call = stmt.expr;
      if (
        call.callee || call.receiver ||
        !(isSwiftRuntimeNoiseCall(call.func) ||
          isObjectiveCARCNoiseCall(call.func))
      ) continue;
      const producers = call.args.filter((arg) =>
        arg instanceof CallExpr || containsObservableEffect(arg)
      );
      if (!producers.length) list.splice(i, 1);
      else if (producers.length === 1 && producers[0] instanceof CallExpr) {
        list[i] = new ExprStmtNode(stmt.addrRange, producers[0]);
      }
    }
  });
}
