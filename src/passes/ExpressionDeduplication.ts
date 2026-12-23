// Local value numbering for the scalar C subset admitted by IntegerCleanup.
// Do this after idiom recovery so a temporary never hides a reciprocal or
// splits the quotient from its correction.
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConstExpr,
  ExprNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
import { variableWrite } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";

interface Value {
  id: number;
  expr: ExprNode;
  inputs: Value[];
  uses: number;
  cost: number;
  shared?: boolean;
  local?: VariableDeclNode;
}

const arithmetic = new Set([
  "+",
  "-",
  "*",
  "&",
  "|",
  "^",
  ">>",
  ">>>",
  "<<",
  "asr",
  "rol",
  "ror",
  "signext",
  "/",
  "%",
  "~/",
  "~%",
]);

function operationCost(e: ExprNode) {
  if (e instanceof BinaryExpr) return e.op === "*" ? 2 : 1;
  return Number(e instanceof UnaryExpr);
}

// Count each shared computation once. Two copies of (a * b + c) then
// need just one temporary. Charge three units for introducing a local.
function select(values: Value[]) {
  let changed = false;
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i], e = v.expr;
    if (!v.uses) continue;
    if (
      v.uses > 1 && e instanceof BinaryExpr && e.integer &&
      [8, 16, 32, 64].includes(e.integer.bits) &&
      (v.uses - 1) * v.cost >= 3
    ) {
      v.shared = true;
      changed = true;
    }
    for (const child of v.inputs) child.uses += v.shared ? 1 : v.uses;
  }
  // An independently shared child may leave its parent cheap enough to
  // inline. Reprice parents in dependency order using the remaining work.
  if (changed) {
    for (const v of values) {
      v.cost = operationCost(v.expr);
      for (const child of v.inputs) if (!child.shared) v.cost += child.cost;
      if ((v.uses - 1) * v.cost < 3) v.shared = false;
    }
  }
  return changed;
}

function expression(stmt: AstNode) {
  if (stmt instanceof VariableDeclNode) return stmt.initializer;
  if (stmt instanceof AssignmentNode) return stmt.value;
  if (stmt instanceof ReturnNode) return stmt.expr;
  if (stmt instanceof IfNode) return stmt.condition;
}

function copyWith<T extends ExprNode>(expr: T, changes: Partial<T>): T {
  return Object.assign(
    Object.create(Object.getPrototypeOf(expr)),
    expr,
    changes,
  );
}

export function deduplicateIntegerExpressions(
  body: BlockNode,
  names: ReadonlyMap<string, TypeInfo>,
  modified: ReadonlySet<string>,
) {
  let next = 0;
  function fresh() {
    let name: string;
    do name = "tmp" + next++; while (names.has(name));
    return name;
  }

  function process(block: BlockNode) {
    const output: AstNode[] = [];
    // Number the RHS before advancing the destination's version. Unrelated
    // writes leave earlier expressions available up to the next branch.
    const versions = new Map<string, number>();
    const values: Value[] = [];
    const buckets = new Map<string, Value[]>();
    const roots = new Map<AstNode, { expr: ExprNode; value: Value }>();
    function number(e: ExprNode, depth = 0): Value | undefined {
      if (depth > 96 || e.annotation || e.address) return;
      const inputs: Value[] = [];
      let cost = operationCost(e);
      let key = String(e.kind);
      if (e instanceof BinaryExpr) {
        // Never pull an expression out of a short-circuited operand.
        if (!e.integer || e.floating || !arithmetic.has(e.op)) return;
        const left = number(e.left, depth + 1),
          right = number(e.right, depth + 1);
        if (!left || !right) return;
        inputs.push(left, right);
        key += `:${e.op}:${left.id}:${right.id}`;
        cost += left.cost + right.cost;
      } else if (e instanceof UnaryExpr || e instanceof CastExpr) {
        const input = number(
          e instanceof UnaryExpr ? e.operand : e.expr,
          depth + 1,
        );
        if (!input) return;
        inputs.push(input);
        key += ":" + input.id;
        cost += input.cost;
      } else if (e instanceof VarRefExpr) {
        key += `:${versions.get(e.name) ?? 0}:${e.name}`;
      } else if (e instanceof ConstExpr) key += ":" + e.value;
      else return;
      // Child IDs cheaply filter candidates. Compare all type, operator
      // and machine-width metadata before merging independently lifted reads.
      const bucket = buckets.get(key) ?? [];
      const known = bucket.find((v) => sameAstValue(e, v.expr, "storage"));
      if (known) return known;
      const value = { id: values.length, expr: e, inputs, cost, uses: 0 };
      values.push(value);
      bucket.push(value);
      buckets.set(key, bucket);
      return value;
    }

    function emit(e: ExprNode, v: Value, owner?: AstNode): ExprNode {
      if (!v.local) {
        // Copy only changed paths. The structurer may share AST nodes
        // between a definition, its consumers and unrelated branch arms.
        let result = e;
        if (e instanceof BinaryExpr) {
          const left = emit(e.left, v.inputs[0]),
            right = emit(e.right, v.inputs[1]);
          if (left !== e.left || right !== e.right) {
            result = copyWith(e, { left, right });
          }
        } else if (e instanceof CastExpr) {
          const expr = emit(e.expr, v.inputs[0]);
          if (expr !== e.expr) result = copyWith(e, { expr });
        } else if (e instanceof UnaryExpr) {
          const operand = emit(e.operand, v.inputs[0]);
          if (operand !== e.operand) result = copyWith(e, { operand });
        }
        if (!v.shared) return result;
        const type = TypeInfo.integer(e.integer!.bits, false);
        if (
          owner instanceof VariableDeclNode && !modified.has(owner.name) &&
          owner.typeInfo.name === type.name &&
          owner.typeInfo.size === type.size
        ) {
          v.local = owner;
          return result;
        }
        v.local = new VariableDeclNode(e.addrRange, fresh(), type, result);
        output.push(v.local);
      }
      const ref = new VarRefExpr(e.addrRange, v.local.name, v.local.typeInfo);
      ref.integer = e.integer;
      return ref;
    }

    let start = 0;
    for (let i = 0; i < block.statements.length; i++) {
      const stmt = block.statements[i];
      const e = expression(stmt);
      if (e instanceof ExprNode) {
        const value = number(e);
        if (value) {
          value.uses++;
          roots.set(stmt, { expr: e, value });
        }
      }
      const write = variableWrite(stmt);
      if (write && i + 1 < block.statements.length) {
        versions.set(write.name, i + 1);
        continue;
      }
      const changed = select(values);
      for (; start <= i; start++) {
        const s = block.statements[start], root = roots.get(s);
        if (changed && root) {
          const result = emit(root.expr, root.value, s);
          if (s instanceof VariableDeclNode) s.initializer = result;
          else if (s instanceof AssignmentNode) s.value = result;
          else if (s instanceof ReturnNode) s.expr = result;
          else if (s instanceof IfNode) s.condition = result;
        }
        output.push(s);
      }
      values.length = 0;
      buckets.clear();
      roots.clear();
      versions.clear();
      if (stmt instanceof IfNode) {
        process(stmt.thenBlock);
        if (stmt.elseBlock) process(stmt.elseBlock);
      } else if (stmt instanceof BlockNode) process(stmt);
    }
    block.statements = output;
  }
  process(body);
}
