import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { operations } from "./IntegerIR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { returnContract } from "./Equivalence.ts";
import type { Contract } from "./Contract.ts";

// Symbolically substitute pure locals. Each branch gets its own environment
// and runs the remaining statements, including any code after the join.
export function statementContract(ast: FunctionNode): Contract {
  const width = ast.signature.returnType.size;
  if (width !== 32 && width !== 64) throw Error("unknown return width");
  const names = new Set(ast.signature.parameters.map((p) => p.name));
  type Env = Map<string, ExprNode | undefined>;
  let budget = 1024;
  function step() {
    if (--budget < 0) throw Error("statement expansion limit");
  }
  function resolve(n: AstNode, env: Env): ExprNode {
    step();
    if (n instanceof ConstExpr) return n;
    if (n instanceof CastExpr && !n.safeCast) {
      return new CastExpr(n.addrRange, n.toType, resolve(n.expr, env));
    }
    if (n instanceof VarRefExpr) {
      if (!env.has(n.name)) {
        if (names.has(n.name)) return n;
        throw Error("unbound variable " + n.name);
      }
      const v = env.get(n.name);
      if (!v) throw Error("uninitialized local " + n.name);
      return v;
    }
    if (n instanceof BinaryExpr && operations.has(n.op) && !n.floating) {
      const result = new BinaryExpr(
        n.addrRange,
        n.op,
        resolve(n.left, env),
        resolve(n.right, env),
        n.typeInfo,
      );
      result.integer = n.integer;
      return result;
    }
    throw Error("unsupported local expression");
  }
  function walk(nodes: AstNode[], env: Env): ExprNode {
    for (const [index, n] of nodes.entries()) {
      step();
      if (n instanceof ReturnNode && n.expr) return resolve(n.expr, env);
      if (n instanceof VariableDeclNode) {
        if (
          names.has(n.name) || env.has(n.name) || n.typeInfo.isPointer ||
          n.typeInfo.isArray ||
          !/^u?int(32|64)_t$/.test(n.typeInfo.name) ||
          (n.typeInfo.size ?? 0) < width
        ) throw Error("unsupported local " + n.name);
        env.set(
          n.name,
          n.initializer ? resolve(n.initializer, env) : undefined,
        );
      } else if (
        n instanceof AssignmentNode && !n.indirectStore &&
        n.target instanceof VarRefExpr && env.has(n.target.name)
      ) {
        env.set(n.target.name, resolve(n.value, env));
      } else if (n instanceof IfNode && !n.swiftPattern) {
        const c = n.condition;
        if (
          !(c instanceof BinaryExpr) || c.floating || c.floatCompareBits ||
          !["==", "!=", "<", ">", "<=", ">="].includes(c.op)
        ) throw Error("unsupported branch predicate");
        const bits = c.integer?.bits ?? c.left.integer?.bits;
        if (
          bits !== width ||
          (c.right.integer && !(c.right instanceof ConstExpr) &&
            c.right.integer.bits !== width)
        ) throw Error("mixed-width branch predicate");
        const cmp = new BinaryExpr(
          c.addrRange,
          c.op,
          resolve(c.left, env),
          resolve(c.right, env),
          c.typeInfo,
        );
        const type = c.left.typeInfo?.name ?? "";
        if (
          !c.integer && /^[<>]/.test(c.op) && !/^u?int(32|64)_t$/.test(type)
        ) throw Error("ambiguous comparison signedness");
        cmp.integer = c.integer ??
          integerSemantics(bits, type.startsWith("int"));
        const rest = nodes.slice(index + 1);
        const arm = (block?: BlockNode) => {
          const body = block?.statements ?? [];
          if (body.some((s) => s instanceof VariableDeclNode)) {
            throw Error("branch-local declaration");
          }
          return walk([...body, ...rest], new Map(env));
        };
        return new ConditionalExpr(
          n.addrRange,
          cmp,
          arm(n.thenBlock),
          arm(n.elseBlock),
          ast.signature.returnType,
        );
      } else throw Error("unsupported statement in return computation");
    }
    throw Error("path without a return");
  }
  const expression = walk(ast.body.statements, new Map());
  // Avoid exponential expansion of shared subexpressions such as v = v + v.
  function count(n: ExprNode) {
    step();
    if (n instanceof CastExpr) count(n.expr);
    if (n instanceof BinaryExpr) {
      count(n.left);
      count(n.right);
    }
    if (n instanceof ConditionalExpr) {
      count(n.condition);
      count(n.whenTrue);
      count(n.whenFalse);
    }
  }
  count(expression);
  return returnContract(
    new FunctionNode(
      ast.addrRange,
      ast.name,
      ast.signature,
      new BlockNode(ast.body.addrRange, [
        new ReturnNode(ast.body.addrRange, expression),
      ]),
    ),
  );
}
