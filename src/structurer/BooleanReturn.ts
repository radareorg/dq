import {
  collectBranchTargets,
  forEachStatementList,
  localFacts,
  someAst,
} from "../ast/AstTraversal.ts";
import {
  booleanValue,
  integerPredicate,
  isBooleanShaped,
  isComparisonOperator,
  negateExpression,
} from "../ast/Condition.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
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

// SETcc results are often combined as bytes, zero-extended, then
// negated to form a status. Only short circuit comparisons of the same
// non-escaping integer local. Both reads were eager in the machine code.
function statusMask(
  fn: FunctionNode,
  list: AstNode[],
  facts: ReturnType<typeof localFacts>,
  name: string,
) {
  const type = fn.signature.returnType;
  const first = list.at(-5),
    second = list.at(-4),
    combine = list.at(-3),
    neg = list.at(-2);
  if (
    !type || !/^(?:int(?:32|64)_t|int|long)$/.test(type.name) ||
    ![32, 64].includes(type.size) ||
    !(first instanceof AssignmentNode && second instanceof AssignmentNode &&
      combine instanceof AssignmentNode && neg instanceof AssignmentNode) ||
    [first, second, combine, neg].some((n) => n.indirectStore) ||
    !(second.target instanceof VarRefExpr)
  ) return false;
  const other = second.target.name;
  const same = (e: AstNode, key = name) =>
    e instanceof VarRefExpr && e.name === key;
  const local = facts.declarations.get(other);
  const out = facts.declarations.get(name);
  if (
    name === other || !out || !local || out.typeInfo.size < type.size ||
    facts.addressTaken.has(name) ||
    facts.addressTaken.has(other) ||
    /volatile|_Atomic/.test(out.typeInfo.name) ||
    !/^(?:u?int(?:8|16|32|64)_t|int|unsigned int)$/.test(local.typeInfo.name) ||
    !same(first.target) || !same(combine.target) || !same(neg.target) ||
    !(neg.value instanceof UnaryExpr && neg.value.op === "-" &&
      same(neg.value.operand)) ||
    neg.value.integer?.bits !== type.size
  ) return false;
  let pair = combine.value;
  if (
    pair instanceof BinaryExpr && pair.op === "&" &&
    pair.right instanceof ConstExpr &&
    pair.right.value === 255
  ) pair = pair.left;
  if (
    !(pair instanceof BinaryExpr) || pair.floating ||
    (pair.op !== "|" && pair.op !== "&") ||
    !(same(pair.left) && same(pair.right, other) ||
      same(pair.right) && same(pair.left, other))
  ) return false;
  const a = integerPredicate(first.value), b = integerPredicate(second.value);
  const pure = (test: BinaryExpr) =>
    isComparisonOperator(test.op) && !test.floating && !test.floatCompareBits &&
    same(test.left, other) && test.right instanceof ConstExpr &&
    !test.right.address &&
    !test.right.literalKind &&
    (typeof test.right.value === "number" ||
      typeof test.right.value === "bigint");
  if (!a || !b || !pure(a) || !pure(b)) return false;
  const range = neg.addrRange;
  const condition = new BinaryExpr(
    pair.addrRange,
    pair.op === "|" ? BinaryOperator.LogOr : BinaryOperator.LogAnd,
    a,
    b,
  );
  list.splice(
    -5,
    5,
    new IfNode(
      range,
      condition,
      new BlockNode(range, [
        new ReturnNode(range, new ConstExpr(range, -1)),
      ]),
    ),
    new ReturnNode(range, new ConstExpr(range, 0)),
  );
  return true;
}

// Two complementary writes to the same local form one select. Require
// a stable local predicate, since the first write can otherwise change
// the second test. Literal arms cannot modify either local.
export function recoverPairedSelects(fn: FunctionNode) {
  const facts = localFacts(fn.body.statements);
  const targets = collectBranchTargets(fn.body.statements);
  function arm(stmt: AstNode) {
    if (
      !(stmt instanceof AssignmentNode) || stmt.indirectStore ||
      !(stmt.target instanceof VarRefExpr) ||
      !(stmt.value instanceof ConditionalExpr)
    ) return;
    const { condition, whenTrue, whenFalse } = stmt.value;
    if (
      !(whenFalse instanceof VarRefExpr) ||
      whenFalse.name !== stmt.target.name ||
      !(whenTrue instanceof ConstExpr) || whenTrue.address ||
      whenTrue.literalKind ||
      whenTrue.doubleValue !== undefined || whenTrue.integerFormat ||
      typeof whenTrue.value !== "number" ||
      !Number.isSafeInteger(whenTrue.value) ||
      whenTrue.value < 0 ||
      !(condition instanceof BinaryExpr) || condition.floating ||
      condition.floatCompareBits ||
      condition.op !== BinaryOperator.Eq &&
        condition.op !== BinaryOperator.Ne ||
      !(condition.left instanceof VarRefExpr) ||
      booleanValue(condition.right) !== false
    ) return;
    const dst = stmt.target.name, test = condition.left.name;
    const type = facts.declarations.get(dst)?.typeInfo;
    if (
      dst === test || facts.addressTaken.has(dst) ||
      facts.addressTaken.has(test) ||
      facts.declarations.get(test)?.typeInfo.name !== "bool" || !type ||
      (whenFalse.integer?.bits ?? whenFalse.typeInfo?.size ?? type.size) <
        type.size ||
      !/^(?:u?int(?:8|16|32|64)_t|int|bool|_Bool)$/.test(type.name)
    ) return;
    return { stmt, dst, test, condition, value: whenTrue };
  }
  forEachStatementList(fn.body, (list) => {
    for (let i = list.length - 1; i > 0; i--) {
      const b = arm(list[i]);
      // A branch into the second write can bypass the first one.
      if (!b || targets.has(b.stmt.addrRange[0])) continue;
      const a = arm(list[i - 1]);
      if (
        !a || a.dst !== b.dst || a.test !== b.test ||
        a.condition.op === b.condition.op ||
        a.condition.integer?.operandBits !== b.condition.integer?.operandBits ||
        a.condition.integer?.bits !== b.condition.integer?.bits
      ) continue;
      const bit = booleanValue(a.value);
      a.stmt.value = bit !== undefined && booleanValue(b.value) === !bit
        ? bit ? a.condition : negateExpression(a.condition)
        : new ConditionalExpr(a.stmt.addrRange, a.condition, a.value, b.value);
      list.splice(i, 1);
    }
  });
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
    if (statusMask(fn, list, facts, name)) return;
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
