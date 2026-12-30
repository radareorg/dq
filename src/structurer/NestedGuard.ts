import { sameAstValue } from "../ast/ValueEquality.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  localFacts,
  variableNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import { booleanValue, isComparisonOperator } from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TestAssignment } from "./TestAssignment.ts";

function sameFallback(a: IfNode, b: IfNode): boolean {
  if (!a.elseBlock || !b.elseBlock) return !a.elseBlock && !b.elseBlock;
  const x = a.elseBlock.statements, y = b.elseBlock.statements;
  if (x.length !== 1 || y.length !== 1) return false;
  const l = x[0], r = y[0];
  return l instanceof AssignmentNode && r instanceof AssignmentNode &&
    !l.indirectStore && !r.indirectStore &&
    l.target instanceof VarRefExpr && r.target instanceof VarRefExpr &&
    l.target.name === r.target.name && booleanValue(l.value) !== undefined &&
    booleanValue(l.value) === booleanValue(r.value);
}

// if (a) { tmp = value; if (tmp op k) work; }
// Keep the write and its conversion on the taken path, including when
// the second test fails and a later statement reads tmp.
export function recoverNestedGuards(fn: FunctionNode) {
  let facts: ReturnType<typeof localFacts> | undefined;
  walkAst(fn.body, (outer) => {
    if (!(outer instanceof IfNode) || !(outer.condition instanceof ExprNode)) {
      return;
    }
    const arm = outer.thenBlock.statements;
    if (arm.length !== 2) return;
    const [set, inner] = arm;
    if (
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof ExprNode) ||
      !(inner instanceof IfNode) || !sameFallback(outer, inner)
    ) return;
    const test = inner.condition;
    if (
      !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
      test.floating || test.floatCompareBits ||
      !(test.right instanceof ConstExpr)
    ) return;
    const read = test.left instanceof CastExpr ? test.left.expr : test.left;
    if (!(read instanceof VarRefExpr) || read.name !== set.target.name) return;
    facts ??= localFacts(fn.body.statements);
    const type = facts.declarations.get(read.name)?.typeInfo;
    if (
      !type || type.isArray || /\bvolatile\b/.test(type.name) ||
      facts.addressTaken.has(read.name)
    ) return;

    const value = new TestAssignment(set.addrRange, set.target, set.value);
    value.typeInfo = type;
    const rhs = cloneAst(test);
    if (rhs.left instanceof CastExpr) rhs.left.expr = value;
    else rhs.left = value;
    outer.condition = new BinaryExpr(
      outer.addrRange,
      BinaryOperator.LogAnd,
      outer.condition,
      rhs,
    );
    outer.thenBlock = inner.thenBlock;
  }, "post");
}

// When two checks branch to the same return, keep the second check's
// private computations on the right of ||. Preserve the assignments so
// the success path still observes the converted values.
export function recoverSharedReturnGuards(
  fn: FunctionNode,
  pointerBits?: number,
) {
  let facts: ReturnType<typeof localFacts> | undefined;
  function local(ref: VarRefExpr) {
    facts ??= localFacts(fn.body.statements);
    const type = facts.declarations.get(ref.name)?.typeInfo;
    if (
      type && !type.isArray && !/\bvolatile\b/.test(type.name) &&
      !facts.addressTaken.has(ref.name)
    ) return type;
  }
  function exit(node: AstNode) {
    if (
      !(node instanceof IfNode) || node.elseBlock || node.swiftPattern ||
      node.thenBlock.statements.length !== 1
    ) return;
    const ret = node.thenBlock.statements[0];
    if (
      ret instanceof ReturnNode && !ret.synthetic &&
      ret.expr instanceof ConstExpr &&
      !ret.expr.address && !ret.expr.literalKind
    ) return ret;
  }
  function bind(set: AstNode, read: ExprNode) {
    if (
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof ExprNode) ||
      !(read instanceof VarRefExpr) || read.name !== set.target.name
    ) return;
    const type = local(read);
    if (!type) return;
    const write = new TestAssignment(set.addrRange, set.target, set.value);
    write.typeInfo = type;
    return write;
  }
  // If both tests jump to the same cleanup, emit its calls once.
  // Any work evaluating the second condition stays on the short-circuit path.
  walkAst(fn.body, (first) => {
    if (
      !(first instanceof IfNode) || first.swiftPattern ||
      !(first.condition instanceof ExprNode) || !first.elseBlock
    ) return;
    const branch = first.elseBlock.statements;
    const second = branch.at(-1);
    if (
      !(second instanceof IfNode) || second.swiftPattern || !second.elseBlock ||
      !(second.condition instanceof ExprNode) || branch.length > 3
    ) return;
    const a = first.thenBlock.statements, b = second.thenBlock.statements;
    if (
      a.length < 2 || a.length !== b.length || !a.every((x, i) => {
        const y = b[i];
        if (x.addrRange[0] !== y.addrRange[0]) return false;
        if (i === a.length - 1) {
          return x instanceof ReturnNode && y instanceof ReturnNode &&
            !x.synthetic && !y.synthetic && !x.flowNull && !y.flowNull &&
            !x.flowUnreachable && !y.flowUnreachable &&
            x.expr instanceof ConstExpr && y.expr instanceof ConstExpr &&
            sameAstValue(x.expr, y.expr);
        }
        return x instanceof ExprStmtNode && y instanceof ExprStmtNode &&
          x.expr instanceof CallExpr && y.expr instanceof CallExpr &&
          sameAstValue(x.expr, y.expr, "copy");
      })
    ) return;
    const test = cloneAst(second.condition);
    if (branch.length > 1) {
      if (
        !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
        test.floating || test.floatCompareBits ||
        !(test.right instanceof ConstExpr)
      ) return;
      const write = bind(branch[branch.length - 2], test.left);
      if (!write) return;
      if (branch.length === 3) {
        // A non-escaping pointer temporary may be overwritten by its own
        // load. Consume the producer once, before the final assignment.
        if (
          !(write.value instanceof MemExpr) || write.value.hardwareRegister ||
          write.value.symbol
        ) return;
        const ptr = bind(branch[0], write.value.expr);
        if (
          !ptr || !(ptr.value instanceof CallExpr) ||
          !(ptr.target instanceof VarRefExpr) ||
          !(write.target instanceof VarRefExpr) ||
          ptr.target.name !== write.target.name ||
          !pointerBits || ptr.typeInfo?.size !== pointerBits ||
          !/^(?:u?int(?:32|64)_t|uintptr_t)$/.test(ptr.typeInfo.name)
        ) return;
        const load = cloneAst(write.value);
        load.expr = ptr.value;
        write.value = load;
      }
      test.left = write;
    }
    first.condition = new BinaryExpr(
      first.addrRange,
      BinaryOperator.LogOr,
      first.condition,
      test,
    );
    first.elseBlock = second.elseBlock;
  }, "post");
  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const first = list[i], a = exit(first);
      if (
        !a || !(first instanceof IfNode) ||
        !(first.condition instanceof ExprNode)
      ) continue;
      let j = i + 1;
      while (j < i + 3 && list[j] instanceof AssignmentNode) j++;
      const second = list[j], b = exit(second);
      if (
        !b || !(second instanceof IfNode) ||
        a.addrRange[0] !== b.addrRange[0] ||
        !a.expr || !b.expr || !sameAstValue(a.expr, b.expr)
      ) continue;
      const test = second.condition;
      if (
        !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
        test.floating || test.floatCompareBits ||
        !(test.right instanceof ConstExpr)
      ) continue;
      const rhs = cloneAst(test);
      if (j > i + 1) {
        const last = bind(list[j - 1], test.left);
        if (!last) continue;
        if (j === i + 3) {
          // C does not sequence arithmetic operands. The other input
          // must be an independent, non-escaping local or a literal.
          const op = last.value;
          if (
            !(op instanceof BinaryExpr) || op.floating ||
            ![
              BinaryOperator.Add,
              BinaryOperator.Sub,
              BinaryOperator.And,
              BinaryOperator.Or,
              BinaryOperator.Xor,
            ].includes(op.op)
          ) continue;
          const left = bind(list[i + 1], op.left);
          const input = left ?? bind(list[i + 1], op.right);
          const other = left ? op.right : op.left;
          if (
            !input || !(input.target instanceof VarRefExpr) ||
            !(last.target instanceof VarRefExpr) ||
            last.target.name === input.target.name ||
            !(other instanceof ConstExpr || other instanceof VarRefExpr &&
                other.name !== input.target.name && local(other) &&
                !variableNames(input.value).has(other.name))
          ) continue;
          const combined = cloneAst(op);
          if (left) combined.left = input;
          else combined.right = input;
          last.value = combined;
        }
        rhs.left = last;
      }
      first.condition = new BinaryExpr(
        first.addrRange,
        BinaryOperator.LogOr,
        first.condition,
        rhs,
      );
      list.splice(i + 1, j - i);
    }
  }, "post");
}
