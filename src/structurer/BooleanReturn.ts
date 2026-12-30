import {
  forEachStatementList,
  localFacts,
  someAst,
} from "../ast/AstTraversal.ts";
import {
  booleanValue,
  integerPredicate,
  isBooleanShaped,
  negateExpression,
} from "../ast/Condition.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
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

// A full-width comparison establishes a bit on the matching edge. It
// remains known through early rejection tests until a conditional write.
// An untested local, a narrow comparison or a call cannot supply that bit.
function guardedBit(list: AstNode[], name: string, bits: number) {
  const outer = list.at(-3), fallback = list.at(-2);
  if (
    !(outer instanceof IfNode && outer.condition instanceof BinaryExpr &&
      fallback) || outer.elseBlock
  ) return;
  const test = outer.condition;
  if (
    test.op !== BinaryOperator.Eq || test.floating || test.floatCompareBits ||
    !(test.left instanceof VarRefExpr) || test.left.name !== name ||
    (test.left.integer?.bits ?? test.left.typeInfo?.size ?? bits) !== bits ||
    (test.integer?.operandBits ?? bits) !== bits
  ) return;
  const bit = booleanValue(test.right);
  if (bit === undefined || result([fallback], name) !== bit) return;
  const returnsLocal = (n?: AstNode) =>
    n instanceof ReturnNode && !n.synthetic && !n.flowUnreachable &&
    !n.flowNull &&
    n.expr instanceof VarRefExpr && n.expr.name === name;
  const body = outer.thenBlock.statements;
  if (body.length < 2 || !returnsLocal(body.at(-1))) return;
  let keep: ExprNode = test;
  for (const [i, n] of body.slice(0, -1).entries()) {
    if (
      !(n instanceof IfNode && n.condition instanceof ExprNode) ||
      n.elseBlock ||
      !isBooleanShaped(n.condition) || someAst(n.condition, (e) =>
        e instanceof CallExpr || e instanceof AssignmentNode)
    ) {
      return;
    }
    const last = i === body.length - 2;
    const arm = n.thenBlock.statements;
    if (
      last
        ? result(arm, name) !== !bit
        : (arm.length !== 2 || !returnsLocal(arm[1]) ||
          result([arm[0]], name) !== bit)
    ) {
      return;
    }
    keep = new BinaryExpr(
      outer.addrRange,
      BinaryOperator.LogAnd,
      keep,
      last ? n.condition : negateExpression(n.condition),
    );
  }
  return bit ? negateExpression(keep) : keep;
}

export function recoverBooleanReturns(fn: FunctionNode) {
  const facts = localFacts(fn.body.statements);
  const { declarations, addressTaken } = facts;
  forEachStatementList(fn.body, (list) => {
    const ret = list.at(-1), branch = list.at(-2);
    if (
      !(ret instanceof ReturnNode && ret.expr instanceof VarRefExpr &&
        branch) ||
      ret.synthetic || ret.flowUnreachable || ret.flowNull
    ) return;
    const name = ret.expr.name;
    const local = declarations.get(name);
    // A register cleared before SETcc can still carry the pointer
    // type of an earlier call. Return the bit directly without converting
    // it through the old pointer, provided the test cannot see the clear.
    const clear = list.at(-3);
    if (
      local && !addressTaken.has(name) &&
      !/volatile|_Atomic/.test(local.typeInfo.name) &&
      /^(?:u?int(?:8|16|32|64)_t|int|bool|_Bool)$/.test(
        fn.signature.returnType?.name ?? "",
      ) &&
      clear instanceof AssignmentNode && !clear.indirectStore &&
      clear.target instanceof VarRefExpr && clear.target.name === name &&
      booleanValue(clear.value) === false &&
      branch instanceof AssignmentNode && !branch.indirectStore &&
      branch.target instanceof VarRefExpr && branch.target.name === name
    ) {
      const predicate = integerPredicate(branch.value);
      if (
        predicate &&
        !someAst(predicate, (n) => n instanceof VarRefExpr && n.name === name)
      ) {
        ret.expr = predicate;
        list.splice(-3, 2);
        return;
      }
    }
    if (
      !local || addressTaken.has(name) || local.typeInfo.isArray ||
      local.typeInfo.isPointer ||
      !/^(?:u?int(?:8|16|32|64)_t|int|bool|_Bool)$/.test(local.typeInfo.name)
    ) return;
    const guarded = guardedBit(list, name, local.typeInfo.size);
    if (guarded) {
      ret.expr = guarded;
      list.splice(list.length - 3, 2);
      return;
    }
    const value = result([branch], name);
    if (!(value instanceof ExprNode)) return;
    ret.expr = value;
    list.splice(list.length - 2, 1);
  });
}
