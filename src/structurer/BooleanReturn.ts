import { forEachStatementList, localFacts } from "../ast/AstTraversal.ts";
import {
  booleanValue,
  isBooleanShaped,
  negateExpression,
} from "../ast/Condition.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// An arm must either store a bit or select it on a second test.
// Keeping the tests ordered preserves short-circuit calls and volatile reads.
function result(
  stmts: AstNode[],
  name: string,
): boolean | ExprNode | undefined {
  if (stmts.length !== 1) return;
  const n = stmts[0];
  if (
    n instanceof AssignmentNode && !n.indirectStore &&
    n.target instanceof VarRefExpr && n.target.name === name
  ) {
    return booleanValue(n.value);
  }
  if (
    !(n instanceof IfNode && n.elseBlock && n.condition instanceof ExprNode) ||
    !isBooleanShaped(n.condition)
  ) return;
  const yes = result(n.thenBlock.statements, name);
  const no = result(n.elseBlock.statements, name);
  if (yes === undefined || no === undefined || yes === no) return;
  const test = n.condition;
  if (typeof yes === "boolean" && typeof no === "boolean") {
    return yes ? test : negateExpression(test);
  }
  if (typeof no === "boolean" && yes instanceof ExprNode) {
    return new BinaryExpr(
      n.addrRange,
      no ? BinaryOperator.LogOr : BinaryOperator.LogAnd,
      no ? negateExpression(test) : test,
      yes,
    );
  }
  if (typeof yes === "boolean" && no instanceof ExprNode) {
    return new BinaryExpr(
      n.addrRange,
      yes ? BinaryOperator.LogOr : BinaryOperator.LogAnd,
      yes ? test : negateExpression(test),
      no,
    );
  }
}

export function recoverBooleanReturns(fn: FunctionNode) {
  const { declarations, addressTaken } = localFacts(fn.body.statements);
  forEachStatementList(fn.body, (list) => {
    const ret = list.at(-1), branch = list.at(-2);
    if (
      !(ret instanceof ReturnNode && ret.expr instanceof VarRefExpr &&
        branch instanceof IfNode) ||
      ret.synthetic || ret.flowUnreachable
    ) return;
    const name = ret.expr.name;
    const local = declarations.get(name);
    if (
      !local || addressTaken.has(name) || local.typeInfo.isArray ||
      local.typeInfo.isPointer ||
      !/^(?:u?int(?:8|16|32|64)_t|int|bool|_Bool)$/.test(local.typeInfo.name)
    ) return;
    const value = result([branch], name);
    if (!(value instanceof ExprNode)) return;
    ret.expr = value;
    list.splice(list.length - 2, 1);
  });
}
