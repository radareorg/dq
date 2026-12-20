// Optional recovery of JVM iterator loops before source rendering.
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  LoopNode,
  LoopType,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  rewriteExpressions,
  statementLists,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { parseJavaMethodDescriptor } from "./JavaTypes.ts";

export function withoutCasts(expr: ExprNode): ExprNode {
  while (expr instanceof CastExpr) expr = expr.expr;
  return expr;
}

function receiver(
  node: AstNode | undefined,
  name: string,
): ExprNode | undefined {
  if (!(node instanceof CallExpr) || node.args.length !== 1) return;
  const method = parseJavaMethodDescriptor(node.func);
  if (method?.name === name && !method.parameterDescriptors.length) {
    return node.args[0];
  }
}

// Follow ordinary call arguments and casts only. A conditional or safe
// call can skip next(), so lifting it into the loop header would be wrong.
function eagerNext(expr: ExprNode, iterator: string): CallExpr | undefined {
  const call = withoutCasts(expr);
  if (!(call instanceof CallExpr) || call.safeCall) return;
  const target = receiver(call, "next");
  if (target instanceof VarRefExpr && target.name === iterator) return call;
  for (const arg of call.args) {
    const next = eagerNext(arg, iterator);
    if (next) return next;
  }
}

/** Replace the iterator setup and consuming while loop together. The caller
 * supplies its liveness check and any names introduced outside the AST. */
export function recoverJvmIteratorLoops(
  fn: FunctionNode,
  deadAfter: (
    fn: FunctionNode,
    list: AstNode[],
    index: number,
    name: string,
  ) => boolean,
  reserved: Iterable<string> = [],
): void {
  const names = new Set(reserved);
  walkAst(fn, (node) => {
    if (node instanceof VarRefExpr || node instanceof VariableDeclNode) {
      names.add(node.name);
    }
  });
  for (const list of statementLists(fn)) {
    for (let i = 1; i < list.length; i++) {
      const loop = list[i];
      if (!(loop instanceof LoopNode) || loop.loopType !== LoopType.While) {
        continue;
      }
      const setup = variableWrite(list[i - 1]);
      const source = receiver(setup?.value, "iterator");
      if (!setup || !source) continue;
      let condition = loop.condition;
      if (
        condition instanceof BinaryExpr && condition.op === BinaryOperator.Ne &&
        condition.right instanceof ConstExpr && condition.right.value === 0
      ) condition = condition.left;
      const iterator = receiver(condition, "hasNext");
      if (
        !(iterator instanceof VarRefExpr) || iterator.name !== setup.name ||
        !deadAfter(fn, list, i, setup.name)
      ) continue;
      const body = loop.body;
      const first = body.statements[0];
      if (
        !first ||
        countAst(
            body,
            (node) => node instanceof VarRefExpr && node.name === setup.name,
          ) !== 1
      ) continue;
      const next = first instanceof AssignmentNode
        ? eagerNext(first.value as ExprNode, setup.name)
        : first instanceof ExprStmtNode
        ? eagerNext(first.expr as ExprNode, setup.name)
        : undefined;
      if (!next) continue;
      let element: VarRefExpr;
      if (
        first instanceof AssignmentNode && first.target instanceof VarRefExpr &&
        withoutCasts(first.value as ExprNode) === next
      ) {
        if (!deadAfter(fn, list, i, first.target.name)) continue;
        element = first.target;
        element.javaType = first.value.javaType ??
          (first.value instanceof CastExpr
            ? first.value.toType.name
            : next.javaType);
        body.statements.shift();
      } else {
        if (!(first instanceof ExprStmtNode)) continue;
        let name = "item";
        for (let n = 2; names.has(name); n++) name = `item${n}`;
        names.add(name);
        element = new VarRefExpr(next.addrRange, name, next.typeInfo);
        element.javaType = next.javaType;
        rewriteExpressions(
          body,
          (expr) =>
            expr === next
              ? new VarRefExpr(expr.addrRange, name, expr.typeInfo)
              : expr,
        );
      }
      loop.loopType = LoopType.ForIn;
      loop.condition = undefined;
      loop.iterationVariable = element;
      loop.iterable = withoutCasts(source);
      list.splice(i - 1, 1);
      i--;
    }
  }
}
