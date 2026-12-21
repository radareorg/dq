// Optional recovery of JVM iterator loops before source rendering.
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  rewriteExpressions,
  someAst,
  statementLists,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { deadAfter } from "./JvmLiveness.ts";
import { parseJavaMethodDescriptor } from "./JavaTypes.ts";

export function withoutCasts(expr: ExprNode): ExprNode {
  while (expr instanceof CastExpr) expr = expr.expr;
  return expr;
}

function receiver(
  node: AstNode | undefined,
  name: string,
): ExprNode | undefined {
  if (
    !(node instanceof CallExpr) || node.args.length !== 1 || node.safeCall ||
    !["invoke-interface", "invoke-virtual"].includes(node.callKind ?? "")
  ) return;
  const method = parseJavaMethodDescriptor(node.func);
  if (!method || method.name !== name || method.parameterDescriptors.length) {
    return;
  }
  if (name === "iterator") {
    if (
      !/^(?:java\.lang\.Iterable|java\.util\.(?:List|Set|Collection|ArrayList|LinkedList|HashSet))$/
        .test(method.owner) ||
      method.returnDescriptor !== "Ljava/util/Iterator;"
    ) return;
  } else if (
    method.owner !== "java.util.Iterator" ||
    method.returnDescriptor !==
      (name === "hasNext" ? "Z" : "Ljava/lang/Object;")
  ) return;
  return node.args[0];
}

// Follow ordinary call arguments and casts only. A conditional or safe
// call can skip next(), so lifting it into the loop header would be wrong.
function eagerNext(expr: ExprNode, iterator: string): CallExpr | undefined {
  const call = withoutCasts(expr);
  if (
    call instanceof BinaryExpr &&
    [
      BinaryOperator.Eq,
      BinaryOperator.Ne,
      BinaryOperator.StrictEq,
      BinaryOperator.StrictNe,
    ].includes(call.op)
  ) return eagerNext(call.left, iterator);
  if (!(call instanceof CallExpr) || call.safeCall || call.callee) return;
  const target = receiver(call, "next");
  if (target instanceof VarRefExpr && target.name === iterator) return call;
  for (const arg of call.args) {
    const next = eagerNext(arg, iterator);
    if (next) return next;
    if (!(arg instanceof VarRefExpr || arg instanceof ConstExpr)) return;
  }
}

/** Match only a single induction variable updated by a constant stride. */
function countedLoop(loop: LoopNode) {
  const { init, iter, condition } = loop;
  if (
    loop.loopType !== LoopType.For || !(init instanceof AssignmentNode) ||
    !(init.target instanceof VarRefExpr) || !(iter instanceof AssignmentNode) ||
    !(iter.target instanceof VarRefExpr) ||
    !(condition instanceof BinaryExpr) ||
    !(condition.left instanceof VarRefExpr)
  ) return;
  const variable = init.target.name;
  const update = iter.value;
  if (
    iter.target.name !== variable || condition.left.name !== variable ||
    !(update instanceof BinaryExpr) || !(update.left instanceof VarRefExpr) ||
    update.left.name !== variable || !(update.right instanceof ConstExpr) ||
    typeof update.right.value !== "number"
  ) return;
  const step = update.op === BinaryOperator.Add
    ? update.right.value
    : update.op === BinaryOperator.Sub
    ? -update.right.value
    : 0;
  if (!Number.isSafeInteger(step) || !step) return;
  if (someAst(loop.body, (node) => variableWrite(node)?.name === variable)) {
    return;
  }
  return {
    variable,
    start: init.value as ExprNode,
    bound: condition.right as ExprNode,
    op: condition.op,
    step,
  };
}

type CountedLoop = NonNullable<ReturnType<typeof countedLoop>>;

// Only follow a saved length within the same straight-line sequence.
function arraySource(bound: ExprNode, list: AstNode[], index: number) {
  let length: AstNode | undefined = bound;
  if (bound instanceof VarRefExpr) {
    const changed = new Set<string>();
    for (let i = index - 1; i >= 0; i--) {
      const write = variableWrite(list[i]);
      if (!write) return;
      if (write.name === bound.name) {
        length = write.value;
        if (
          length instanceof MemberAccessExpr &&
          length.object instanceof VarRefExpr &&
          changed.has(length.object.name)
        ) return;
        break;
      }
      changed.add(write.name);
    }
  }
  if (
    length instanceof MemberAccessExpr && length.member === "length" &&
    length.object instanceof VarRefExpr
  ) return length.object;
}

function liftElement(
  loop: LoopNode,
  source: ExprNode,
  value: ExprNode,
  names: Set<string>,
  dead: (name: string) => boolean,
  fresh = false,
) {
  const first = loop.body.statements[0];
  let element: VarRefExpr;
  if (
    !fresh && first instanceof AssignmentNode &&
    first.target instanceof VarRefExpr &&
    withoutCasts(first.value as ExprNode) === value
  ) {
    const name = first.target.name;
    if (
      !dead(name) ||
      someAst(
        loop.body.statements.slice(1),
        (node) => variableWrite(node)?.name === name,
      )
    ) return false;
    element = first.target;
    element.javaType = first.value.javaType ??
      (first.value instanceof CastExpr
        ? first.value.toType.name
        : value.javaType);
    loop.body.statements.shift();
  } else {
    let name = "item";
    for (let n = 2; names.has(name); n++) name = `item${n}`;
    names.add(name);
    element = new VarRefExpr(value.addrRange, name, value.typeInfo);
    element.javaType = value.javaType;
    rewriteExpressions(
      loop.body,
      (expr) => {
        if (expr !== value) return expr;
        const read = new VarRefExpr(expr.addrRange, name, expr.typeInfo);
        read.javaType = element.javaType;
        return read;
      },
    );
  }
  loop.loopType = LoopType.ForIn;
  loop.init = loop.condition = loop.iter = undefined;
  loop.iterationVariable = element;
  loop.iterable = source;
  return true;
}

function recoverArrayLoop(
  loop: LoopNode,
  range: CountedLoop,
  list: AstNode[],
  index: number,
  names: Set<string>,
  dead: (name: string) => boolean,
) {
  if (
    range.step !== 1 || !(range.start instanceof ConstExpr) ||
    range.start.value !== 0 ||
    (range.op !== BinaryOperator.Lt && range.op !== BinaryOperator.Ne)
  ) return;
  const { bound, variable } = range;
  const array = arraySource(bound, list, index);
  if (!array || array.name === variable || !dead(variable)) return;
  // A store to a[i] must stay indexed. Only lift a single read, before
  // any other statement can modify the array or its cached length.
  const first = loop.body.statements[0];
  if (
    !first ||
    countAst(
        loop.body,
        (node) => node instanceof VarRefExpr && node.name === variable,
      ) !== 1
  ) return;
  if (
    someAst(loop.body, (node) => {
      const write = variableWrite(node);
      return !!write &&
        (write.name === array.name ||
          (bound instanceof VarRefExpr && write.name === bound.name));
    })
  ) return;
  let access: ArrayAccessExpr | undefined;
  walkAst(first, (node, parent, key) => {
    if (
      node instanceof ArrayAccessExpr && node.array instanceof VarRefExpr &&
      node.array.name === array.name &&
      node.index instanceof VarRefExpr && node.index.name === variable &&
      !(parent instanceof AssignmentNode && key === "target")
    ) access = node;
  });
  if (access) liftElement(loop, array, access, names, dead);
}

/** Read final loop bounds after jump cleanup and mutable beforeRender hooks.
 * Never cache a bound across edits to the same loop object. */
export function jvmRanges(fn: FunctionNode) {
  const ranges = new Map<LoopNode, CountedLoop>();
  for (const list of statementLists(fn)) {
    list.forEach((loop, index) => {
      if (!(loop instanceof LoopNode) || loop.loopType !== LoopType.For) return;
      const range = countedLoop(loop);
      if (!range || !deadAfter(fn, list, index, range.variable)) return;
      const { bound, step, op, variable } = range;
      if (
        !(bound instanceof ConstExpr || bound instanceof VarRefExpr ||
          bound instanceof MemberAccessExpr && bound.member === "length" &&
            bound.object instanceof VarRefExpr)
      ) return;
      const base = bound instanceof MemberAccessExpr ? bound.object : bound;
      if (
        base instanceof VarRefExpr &&
        (base.name === variable ||
          someAst(loop.body, (node) => variableWrite(node)?.name === base.name))
      ) return;
      if (
        step > 0
          ? op !== BinaryOperator.Lt && op !== BinaryOperator.Le
          : op !== BinaryOperator.Gt && op !== BinaryOperator.Ge
      ) return;
      ranges.set(loop, range);
    });
  }
  return ranges;
}

/** Recover for-in nodes before local analysis. */
export function recoverJvmLoops(
  fn: FunctionNode,
  reserved: Iterable<string> = [],
  mode: "java" | "kotlin" = "kotlin",
) {
  const names = new Set(reserved);
  walkAst(fn, (node) => {
    if (node instanceof VarRefExpr || node instanceof VariableDeclNode) {
      names.add(node.name);
    }
  });
  for (const list of statementLists(fn)) {
    for (let i = 0; i < list.length; i++) {
      const loop = list[i];
      if (!(loop instanceof LoopNode)) continue;
      const dead = (name: string) => deadAfter(fn, list, i, name);
      if (loop.loopType === LoopType.For) {
        const range = countedLoop(loop);
        if (range && mode === "kotlin") {
          recoverArrayLoop(loop, range, list, i, names, dead);
        }
        continue;
      }
      if (i === 0 || loop.loopType !== LoopType.While) {
        continue;
      }
      // A constant counter initializer between iterator() and the loop
      // is independent unless it overwrites the source or iterator.
      const prior = variableWrite(list[i - 1]);
      const init = prior?.value instanceof ConstExpr ? prior : undefined;
      const start = i - (init ? 2 : 1);
      if (start < 0) continue;
      const setup = init ? variableWrite(list[start]) : prior;
      const source = receiver(setup?.value, "iterator");
      if (
        !setup || !source || init && (!(source instanceof VarRefExpr) ||
            init.name === source.name || init.name === setup.name)
      ) continue;
      let condition = loop.condition;
      if (
        condition instanceof BinaryExpr && condition.op === BinaryOperator.Ne &&
        condition.right instanceof ConstExpr && condition.right.value === 0
      ) condition = condition.left;
      const iterator = receiver(condition, "hasNext");
      if (
        !(iterator instanceof VarRefExpr) || iterator.name !== setup.name ||
        !dead(setup.name)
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
      const next = first instanceof AssignmentNode &&
          first.target instanceof VarRefExpr
        ? eagerNext(first.value as ExprNode, setup.name)
        : first instanceof ExprStmtNode
        ? eagerNext(first.expr as ExprNode, setup.name)
        : first instanceof IfNode
        ? eagerNext(first.condition as ExprNode, setup.name)
        : undefined;
      if (!next) continue;
      next.javaType ??= "java.lang.Object";
      if (
        !liftElement(
          loop,
          source,
          next,
          names,
          dead,
          mode === "java" ||
            first instanceof AssignmentNode && first.value instanceof CastExpr,
        )
      ) continue;
      list.splice(start, 1);
      i--;
    }
  }
}
