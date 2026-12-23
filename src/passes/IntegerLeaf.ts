// Evaluate small scalar-only leaves on a copy. Keep the original CFG-shaped
// AST unless an exact idiom accounts for the complete returned value.
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CastExpr,
  cloneAst,
  ConditionalExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { countAst, rewriteExpressions, someAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { literal, scalar } from "./IntegerViews.ts";

type Values = Map<string, ExprNode>;
function cast(e: ExprNode, type: TypeInfo) {
  const t = scalar(type)!;
  if (e instanceof CastExpr && e.toType.name === type.name) return e;
  const c = new CastExpr(e.addrRange, type, e);
  c.integer = integerSemantics(t.bits, !t.unsigned);
  return c;
}

// Called after the scalar purity and type checks in IntegerCleanup. Bound
// substitution work even for diamonds and repeatedly doubled expressions.
export function integerLeaf(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
): ExprNode | undefined {
  const params = new Set(fn.signature.parameters.map((p) => p.name));
  if (
    countAst(fn.body, () => true) > 192 ||
    someAst(fn.body, (e) =>
      e instanceof BinaryExpr &&
      (![
        "+",
        "*",
        "signext",
        "-",
        "&",
        "|",
        "^",
        "<<",
        ">>",
        ">>>",
        "asr",
        "rol",
        "ror",
        "==",
        "!=",
        "<",
        ">",
        "<=",
        ">=",
        "%",
      ].includes(e.op) ||
        e.op === "%" && (literal(e.right) ?? 0n) <= 0n))
  ) return;
  let budget = 512;
  const resolve = (node: AstNode | undefined, values: Values) => {
    if (!(node instanceof ExprNode)) return;
    let valid = true;
    const result = rewriteExpressions(cloneAst(node), (e) => {
      if (!(e instanceof VarRefExpr)) return e;
      const v = values.get(e.name);
      if (!v) {
        if (!params.has(e.name)) valid = false;
        return e;
      }
      if ((budget -= countAst(v, () => true)) < 0) {
        valid = false;
        return e;
      }
      const replacement = cloneAst(v);
      return e.integer
        ? cast(replacement, TypeInfo.integer(e.integer.bits, e.integer.signed))
        : replacement;
    });
    if (valid && result instanceof ExprNode) return result;
  };
  // null denotes fallthrough. Undefined abandons the proof.
  const run = (
    list: AstNode[],
    values: Values,
  ): ExprNode | null | undefined => {
    for (const [index, s] of list.entries()) {
      if (--budget < 0) return;
      if (s instanceof ReturnNode) return resolve(s.expr, values);
      if (s instanceof IfNode) {
        const test = resolve(s.condition, values);
        if (!test) return;
        const yes = new Map(values), no = new Map(values);
        const arms = [s.thenBlock.statements, s.elseBlock?.statements ?? []];
        if (arms.some((arm) => someAst(arm, (n) => n instanceof ReturnNode))) {
          // A nested early return can still fall through both joins.
          const tail = list.slice(index + 1);
          const a = run([...arms[0], ...tail], yes);
          const b = run([...arms[1], ...tail], no);
          return a && b
            ? new ConditionalExpr(s.addrRange, test, a, b)
            : undefined;
        }
        if (run(arms[0], yes) !== null || run(arms[1], no) !== null) return;
        for (const name of new Set([...yes.keys(), ...no.keys()])) {
          const left = yes.get(name), right = no.get(name);
          if (!left || !right) values.delete(name);
          else if (left !== right) {
            values.set(
              name,
              new ConditionalExpr(s.addrRange, test, left, right),
            );
          }
        }
        continue;
      }
      const decl = s instanceof VariableDeclNode;
      const name = decl
        ? s.name
        : s instanceof AssignmentNode && s.target instanceof VarRefExpr
        ? s.target.name
        : undefined;
      if (!name || params.has(name)) return;
      if (decl && !s.initializer) continue;
      const value = resolve(
        decl ? s.initializer : (s as AssignmentNode).value,
        values,
      );
      const type = types.get(name);
      if (!type || scalar(type)?.category !== "integer" || !value) return;
      values.set(name, cast(value, type));
    }
    return null;
  };
  return run(fn.body.statements, new Map()) ?? undefined;
}
