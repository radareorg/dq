import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { literal, low, sameInput, scalar } from "./IntegerViews.ts";

function zeroTest(test: AstNode | undefined, op: string) {
  if (
    !(test instanceof BinaryExpr) || test.op !== op ||
    literal(test.right) !== 0n
  ) return;
  return test.left instanceof VarRefExpr ? test.left : undefined;
}

function view(value: ExprNode) {
  if (value instanceof CastExpr) return scalar(value.toType)?.bits;
  if (
    value instanceof BinaryExpr && value.op === "&" &&
    [value.left, value.right].some((v) => literal(v) === 0xffffffffn)
  ) return 32;
  return value.integer?.bits;
}

function updates(value: ExprNode, name: string, bits: number, step: number) {
  const expr = low(value, bits);
  if (
    !(expr instanceof BinaryExpr) || (expr.integer?.bits ?? bits) < bits ||
    !(expr.left instanceof VarRefExpr) || expr.left.name !== name ||
    (expr.left.integer?.bits ?? bits) < bits
  ) return false;
  return expr.op === "+" && literal(expr.right) === BigInt(step) ||
    expr.op === "-" && literal(expr.right) === BigInt(-step);
}

function clears(value: ExprNode, name: string, bits: number) {
  const e = low(value, bits);
  if (
    !(e instanceof BinaryExpr) || e.op !== "&" ||
    (e.integer?.bits ?? bits) < bits
  ) return false;
  return [[e.left, e.right], [e.right, e.left]].some(([x, dec]) => {
    const ref = low(x, bits);
    return ref instanceof VarRefExpr && ref.name === name &&
      (ref.integer?.bits ?? bits) >= bits && updates(dec, name, bits, -1);
  });
}

// Restrict the replacement to scalar leaves returning the counter. This
// makes the discarded word and any copy used by the latch dead on exit.
export function recoverPopcountLoop(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
) {
  const list = fn.body.statements, ret = list.at(-1);
  if (!(ret instanceof ReturnNode && ret.expr instanceof VarRefExpr)) return;
  const count = ret.expr.name;
  const width = (name: string) => scalar(types.get(name))?.bits ?? 0;
  const params = new Set(fn.signature.parameters.map((p) => p.name));
  if (
    scalar(types.get(count))?.category !== "integer" || width(count) < 8 ||
    (ret.expr.integer?.bits ?? 8) < 8 || params.has(count)
  ) return;
  const initial = new Map<string, ExprNode>();
  let guard: BinaryExpr | undefined;
  let aliases: Map<string, ExprNode> | undefined;
  let loop: LoopNode | undefined;
  const prefix = (stmts: AstNode[]) => {
    for (const s of stmts) {
      if (loop) return false;
      if (s instanceof LoopNode) {
        loop = s;
        continue;
      }
      if (
        s instanceof IfNode && !guard && !s.elseBlock &&
        s.condition instanceof BinaryExpr
      ) {
        guard = s.condition;
        aliases = new Map(initial);
        const arm = s.thenBlock.statements;
        if (guard.op === "==") {
          if (
            arm.length !== 1 ||
            !(arm[0] instanceof ReturnNode &&
              arm[0].expr instanceof ConstExpr && literal(arm[0].expr) === 0n)
          ) return false;
        } else if (
          guard.op !== "!=" || !initial.has(count) ||
          literal(initial.get(count)!) !== 0n || !prefix(arm) || !loop
        ) return false;
        continue;
      }
      const name = s instanceof VariableDeclNode
        ? s.name
        : s instanceof AssignmentNode && s.target instanceof VarRefExpr
        ? s.target.name
        : undefined;
      if (!name || params.has(name)) return false;
      const value = s instanceof VariableDeclNode
        ? s.initializer
        : (s as AssignmentNode).value;
      if (value === undefined) continue;
      if (
        !(value instanceof ExprNode) ||
        someAst(
          value,
          (n) =>
            n instanceof BinaryExpr
              ? n.op !== "&" && n.op !== "^"
              : n instanceof VarRefExpr
              ? !params.has(n.name)
              : !(n instanceof ConstExpr || n instanceof CastExpr),
        )
      ) return false;
      initial.set(name, value);
    }
    return true;
  };
  if (
    !prefix(list.slice(0, -1)) || !loop || loop.init || loop.iter ||
    loop.loopLabel ||
    loop.loopType !== (guard ? LoopType.DoWhile : LoopType.While) ||
    !initial.has(count) || literal(initial.get(count)!) !== 0n
  ) return;
  const latch = zeroTest(loop.condition, "!=");
  if (!latch) return;
  const body = loop.body.statements;
  if (body.length !== 2 && body.length !== 3) return;
  const writes = new Map<string, ExprNode>();
  for (const stmt of body) {
    if (
      !(stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr &&
        stmt.value instanceof ExprNode) ||
      writes.has(stmt.target.name)
    ) return;
    writes.set(stmt.target.name, stmt.value);
  }
  const inc = writes.get(count);
  if (!inc || !updates(inc, count, 8, 1)) return;
  writes.delete(count);
  const word = [...writes.keys()].at(-1)!;
  if (
    writes.size === 2 &&
      (!guard || writes.keys().next().value !== latch.name) ||
    writes.size === 1 && word !== latch.name
  ) return;
  const input = initial.get(word) ??
    (params.has(word) ? new VarRefExpr(loop.addrRange, word) : undefined);
  if (!input) return;
  const bits = Math.min(width(word), view(input) ?? width(word));
  if (
    scalar(types.get(word))?.category !== "integer" ||
    scalar(types.get(latch.name))?.category !== "integer" ||
    (guard?.integer?.bits ?? bits) < bits ||
    (loop.condition instanceof BinaryExpr &&
      (loop.condition.integer?.bits ?? bits) < bits)
  ) return;
  if (
    ![32, 64].includes(bits) ||
    (latch.integer?.bits ?? width(latch.name)) < bits
  ) return;
  for (const [name, value] of writes) {
    if (
      width(name) < bits ||
      Math.min(width(name), view(value) ?? width(name)) !== bits ||
      !clears(value, word, bits)
    ) return;
  }
  const source = low(input, bits);
  const param = (e: ExprNode) =>
    e instanceof VarRefExpr && params.has(e.name) && width(e.name) >= bits &&
    (e.integer?.bits ?? bits) >= bits;
  const xor = source instanceof BinaryExpr && source.op === "^" &&
    (source.integer?.bits ?? bits) >= bits &&
    param(low(source.left, bits)) && param(low(source.right, bits));
  if (!param(source) && !xor) return;
  if (guard) {
    const resolve = (e: ExprNode) => {
      if (
        !(e instanceof VarRefExpr) ||
        (e.integer?.bits ?? width(e.name)) !== bits || width(e.name) < bits
      ) return;
      return aliases?.get(e.name) ?? e;
    };
    const a = resolve(guard.left), b = resolve(guard.right);
    if (!a) return;
    if (literal(guard.right) === 0n) {
      if (a !== input && !sameInput(a, source, bits)) return;
    } else if (
      !b || !xor ||
      ![[a, b], [b, a]].some(([x, y]) =>
        sameInput(source.left, x, bits) && sameInput(source.right, y, bits)
      )
    ) return;
  }
  const pop = new UnaryExpr(
    loop.addrRange,
    UnaryOperator.PopCount,
    source,
    fn.signature.returnType,
  );
  pop.integer = integerSemantics(bits);
  ret.expr = pop;
  fn.body.statements = [ret];
}
