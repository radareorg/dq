import {
  forEachStatementList,
  localFacts,
  someAst,
  variableNames,
} from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  CallExpr,
  ConstExpr,
  type FunctionNode,
  MemExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";

// Call setup may have forwarded a register's load into the call but left
// the register write in place. If the result overwrites the same local,
// keep just the forwarded read. Equal addresses alone do not prove sharing.
export function removeForwardedLoads(fn: FunctionNode) {
  let facts: ReturnType<typeof localFacts> | undefined;
  forEachStatementList(fn.body, (list) => {
    for (let i = list.length - 1; i > 0; i--) {
      const prep = list[i - 1], store = list[i];
      if (
        !(prep instanceof AssignmentNode && prep.target instanceof VarRefExpr &&
          prep.value instanceof MemExpr &&
          store instanceof AssignmentNode &&
          store.target instanceof VarRefExpr &&
          store.value instanceof CallExpr) ||
        prep.indirectStore || store.indirectStore ||
        prep.target.name !== store.target.name
      ) continue;
      const call = store.value, load = prep.value, name = prep.target.name;
      if (
        call.callee || call.receiver || call.doesNotReturn ||
        call.typeInfo?.name === "void" ||
        call.args.filter((v) => v === load).length !== 1 ||
        !call.args.every((v) =>
          v === load || v instanceof ConstExpr || v instanceof VarRefExpr
        ) ||
        variableNames(call).has(name) || someAst(load.expr, (n) =>
          n instanceof CallExpr || n instanceof AssignmentNode ||
          n instanceof MemExpr)
      ) {
        continue;
      }
      facts ??= localFacts(fn.body);
      const type = facts.declarations.get(name)?.typeInfo;
      if (
        !type || !/^u?int(8|16|32|64)_t$/.test(type.name) ||
        type.size !== load.typeInfo?.size || facts.addressTaken.has(name)
      ) {
        continue;
      }
      list.splice(i - 1, 1);
      i--;
    }
  });
}
