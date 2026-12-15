import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  MemberAccessExpr,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
} from "../ast/AstTraversal.ts";
import { isBooleanShaped, negateExpression } from "../ast/Condition.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";

const literal = (n: AstNode, v: number) =>
  n instanceof ConstExpr && typeof n.value !== "string" &&
  Number(n.value) === v;
const bool = (n: ExprNode) =>
  /^(Bool|bool)$/.test(n.typeInfo?.name ?? "") || isBooleanShaped(n);

export function recoverSwiftBools(
  fn: FunctionNode,
  facts: readonly CPlusPlusClassFact[],
): void {
  const params = new Set(
    fn.signature.parameters.filter((p) => p.type.name === "Bool").map((p) =>
      p.name
    ),
  );
  rewriteExpressions(fn.body, (n) => {
    if (
      n instanceof BinaryExpr &&
      (n.op === BinaryOperator.Eq || n.op === BinaryOperator.Ne) &&
      literal(n.right, 0) &&
      n.left instanceof BinaryExpr && n.left.op === BinaryOperator.And &&
      literal(n.left.right, 1) &&
      n.left.left instanceof VarRefExpr && params.has(n.left.left.name)
    ) {
      n.left.left.typeInfo = TypeInfo.boolean();
      return n.op === BinaryOperator.Eq
        ? negateExpression(n.left.left)
        : n.left.left;
    }
    return n;
  });
  const type = fn.signature.returnType.name;
  if (type !== "Bool" && type !== "Bool?") return;
  const optional = type === "Bool?";
  function decode(v: ExprNode): ExprNode {
    const r = v.addrRange;
    if (literal(v, 0) || literal(v, 1)) {
      return new ConstExpr(r, literal(v, 1) ? 1 : 0, TypeInfo.boolean());
    }
    if (optional && literal(v, 2)) return new VarRefExpr(r, "nil");
    if (v instanceof ConditionalExpr) {
      if (
        literal(v.whenTrue, 1) && literal(v.whenFalse, 0) && bool(v.condition)
      ) return v.condition;
      if (
        literal(v.whenTrue, 0) && literal(v.whenFalse, 1) && bool(v.condition)
      ) return negateExpression(v.condition);
      const test = v.condition;
      // A payload-free two-case enum's nil byte (2) is also Bool?.none.
      if (
        optional && test instanceof BinaryExpr &&
        test.op === BinaryOperator.Eq &&
        test.left instanceof MemberAccessExpr &&
        test.right instanceof VarRefExpr && test.right.name === "nil" &&
        v.whenTrue instanceof MemberAccessExpr &&
        v.whenTrue.member === test.left.member &&
        v.whenTrue.object instanceof VarRefExpr &&
        test.left.object instanceof VarRefExpr &&
        v.whenTrue.object.name === test.left.object.name &&
        v.whenTrue.typeInfo?.name?.endsWith("?") &&
        swiftEnumCases(facts, v.whenTrue.typeInfo.name.slice(0, -1))?.length ===
          2
      ) v.whenTrue = new VarRefExpr(r, "nil");
      v.whenTrue = decode(v.whenTrue);
      v.whenFalse = decode(v.whenFalse);
      return v;
    }
    if (v instanceof CastExpr && /^u?int\d+_t$/.test(v.toType.name)) {
      const inner = decode(v.expr);
      if (bool(inner) || inner instanceof VarRefExpr && inner.name === "nil") {
        return inner;
      }
    }
    if (
      v instanceof BinaryExpr && v.op === BinaryOperator.And &&
      literal(v.right, 1)
    ) {
      const inner = decode(v.left);
      if (bool(inner)) return inner;
    }
    if (
      v instanceof BinaryExpr && v.op === BinaryOperator.Xor &&
      literal(v.right, 1) && bool(v.left)
    ) {
      return new UnaryExpr(
        r,
        UnaryOperator.LogicalNot,
        v.left,
        TypeInfo.boolean(),
      );
    }
    return v;
  }
  const structured = !someAst(fn.body, (n) => n instanceof GotoNode);
  function fold(stmts: AstNode[]) {
    const tail = stmts.at(-1), branch = stmts.at(-2);
    // A terminal arm cannot contribute a value to the join. Keep the
    // return beside its sole remaining definition before peeling copies.
    if (
      structured && tail instanceof ReturnNode && branch instanceof IfNode &&
      branch.elseBlock
    ) {
      const a = branch.thenBlock.statements, b = branch.elseBlock.statements;
      const left = a.at(-1) instanceof ReturnNode,
        right = b.at(-1) instanceof ReturnNode;
      if (left !== right && (left ? b : a).at(-1) instanceof AssignmentNode) {
        stmts.pop();
        (left ? b : a).push(tail);
      }
    }
    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      for (const child of childStatementLists(stmt)) fold(child);
      if (!(stmt instanceof ReturnNode) || !(stmt.expr instanceof ExprNode)) {
        continue;
      }
      // Fold adjacent register copies without crossing calls, joins, or
      // other effects. Only peel bit tests/casts of a single register.
      let result = stmt.expr;
      while (i > 0) {
        const prev = stmts[i - 1];
        if (
          !(prev instanceof AssignmentNode) ||
          !(prev.target instanceof VarRefExpr) ||
          !/^[wx]\d+$/.test(prev.target.name) ||
          !(prev.value instanceof ExprNode)
        ) break;
        const name = prev.target.name;
        let read = result;
        while (
          read instanceof CastExpr ||
          (read instanceof BinaryExpr &&
            (read.op === BinaryOperator.And ||
              read.op === BinaryOperator.Xor) &&
            literal(read.right, 1))
        ) {
          read = read instanceof CastExpr ? read.expr : read.left;
        }
        if (!(read instanceof VarRefExpr) || read.name !== name) break;
        result = replaceVariableReads(
          result,
          name,
          () => prev.value as ExprNode,
        ) as ExprNode;
        stmts.splice(--i, 1);
      }
      stmt.expr = decode(result);
    }
  }
  fold(fn.body.statements);
}
