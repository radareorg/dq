import {
  AbiProjectionExpr,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  rewriteExpressions,
  variableReadNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";

function written(n: AstNode) {
  return n instanceof VariableDeclNode
    ? n.name
    : n instanceof AssignmentNode && n.target instanceof VarRefExpr
    ? n.target.name
    : undefined;
}
interface Tag {
  value: ExprNode;
  cases: string[];
  optional: boolean;
}

export function recoverSwiftEnums(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
): void {
  const owner = facts.find((c) => c.name === info.owner);
  const tags = new Map<string, Tag>();
  // A simplified name is resolved only in the declaring module. Unknown
  // parameter layouts must not shift the slots of subsequent arguments.
  if (info.abiParams.length === 1 && info.params.length === 1 && info.owner) {
    const name = info.params[0];
    const type = info.owner.split(".")[0] + "." + name.replace(/\?$/, "");
    const cases = swiftEnumCases(facts, type);
    const arg = fn.signature.parameters.find((p) =>
      p.storage === "x0" || p.storage === "w0"
    );
    if (cases && arg) {
      arg.type = new TypeInfo(name, 8) as any;
      arg.weakType = false;
      tags.set(arg.name, {
        value: new VarRefExpr(fn.addrRange, arg.name, arg.type),
        cases,
        optional: name.endsWith("?"),
      });
    }
  }
  if (!owner && !tags.size) return;
  const immutableSelf = info.ownerKind === "Structure" && !fn.receiver;
  const self = new Set<string>(["self"]);
  const assigned = new Set<string>();
  walkAst(fn.body, (n) => {
    if (n instanceof AssignmentNode && n.target instanceof VarRefExpr) {
      assigned.add(n.target.name);
    }
  });
  // A register initialized from the receiver and never written again
  // remains the same receiver even across calls.
  for (const s of fn.body.statements) {
    if (
      s instanceof VariableDeclNode && s.initializer instanceof VarRefExpr &&
      s.initializer.name === "self" && !assigned.has(s.name)
    ) self.add(s.name);
  }
  const fields = owner?.fields ?? [];
  const member = (e: MemberAccessExpr) => {
    if (!(e.object instanceof VarRefExpr) || !self.has(e.object.name)) return;
    return fields.find((f) => f.name === e.member && f.offset !== undefined);
  };
  rewriteExpressions(fn.body, (n) => {
    if (
      n instanceof MemExpr && !n.hardwareRegister &&
      n.expr instanceof BinaryExpr && n.expr.op === BinaryOperator.Add &&
      n.expr.left instanceof VarRefExpr && self.has(n.expr.left.name) &&
      n.expr.right instanceof ConstExpr
    ) {
      const offset = Number(n.expr.right.value);
      const matches = fields.filter((f) => f.offset === offset);
      if (matches.length === 1) {
        n = new MemberAccessExpr(
          n.addrRange,
          new VarRefExpr(n.addrRange, "self"),
          matches[0].name,
          n.typeInfo,
        );
      }
    }
    if (n instanceof MemberAccessExpr) {
      const f = member(n);
      if (f?.type === "Swift.Bool" || f?.type === "Swift.Double") {
        n.typeInfo = new TypeInfo(
          f.type.slice(6),
          f.type === "Swift.Bool" ? 8 : 64,
        );
      }
    }
    return n;
  });
  const removable = new Set<AstNode>();
  function scan(list: AstNode[], source: Map<string, Tag>) {
    const values = new Map(source);
    const tag = (n: AstNode | undefined): Tag | undefined => {
      if (n instanceof VarRefExpr) return values.get(n.name);
      if (
        n instanceof BinaryExpr && n.op === BinaryOperator.And &&
        n.right instanceof ConstExpr && Number(n.right.value) === 255
      ) return tag(n.left);
      if (n instanceof CastExpr && /^u?int\d+_t$/.test(n.toType.name)) {
        return tag(n.expr);
      }
      if (
        n instanceof AbiProjectionExpr && n.representation === "optional" &&
        n.word === 1
      ) return { value: n.value, cases: [""], optional: true };
      if (n instanceof MemberAccessExpr && immutableSelf) {
        const field = member(n);
        const cases = field?.type &&
          swiftEnumCases(facts, field.type.replace(/\?$/, ""));
        if (cases) {
          return { value: n, cases, optional: field!.type!.endsWith("?") };
        }
      }
    };
    const decode = (n: ExprNode): ExprNode => {
      if (
        !(n instanceof BinaryExpr) ||
        ![BinaryOperator.Eq, BinaryOperator.Ne].includes(n.op) ||
        !(n.right instanceof ConstExpr)
      ) return n;
      const known = tag(n.left);
      if (!known) return n;
      const i = Number(n.right.value);
      const name = known.cases[i];
      if (name) {
        return new BinaryExpr(
          n.addrRange,
          n.op,
          cloneAst(known.value),
          new VarRefExpr(n.addrRange, "." + name),
        );
      }
      if (
        known.optional &&
        (i === known.cases.length || (i === 0 && known.cases[0] === ""))
      ) {
        const op = i === 0
          ? (n.op === BinaryOperator.Eq ? BinaryOperator.Ne : BinaryOperator.Eq)
          : n.op;
        return new BinaryExpr(
          n.addrRange,
          op,
          cloneAst(known.value),
          new VarRefExpr(n.addrRange, "nil"),
        );
      }
      return n;
    };
    for (const stmt of list) {
      const children = childStatementLists(stmt);
      if (children.length) {
        const writes = new Set<string>();
        walkAst(stmt, (n) => {
          const dst = written(n);
          if (dst) writes.add(dst);
        });
        if (stmt instanceof LoopNode) {
          for (const name of writes) values.delete(name);
        }
        if (stmt instanceof IfNode) {
          stmt.condition = rewriteExpressions(stmt.condition, decode);
        }
        for (const child of children) scan(child, values);
        for (const name of writes) values.delete(name);
        continue;
      }
      rewriteExpressions(stmt, decode);
      const dst = written(stmt);
      if (!dst) continue;
      const value = tag(
        stmt instanceof VariableDeclNode
          ? stmt.initializer
          : (stmt as AssignmentNode).value,
      );
      values.delete(dst);
      if (value) {
        values.set(dst, value);
        removable.add(stmt);
      }
    }
  }
  scan(fn.body.statements, tags);
  const reads = variableReadNames(fn.body);
  const remaining = new Set<string>();
  walkAst(fn.body, (n) => {
    if (
      n instanceof AssignmentNode && !removable.has(n) &&
      n.target instanceof VarRefExpr
    ) remaining.add(n.target.name);
  });
  function cleanup(list: AstNode[]) {
    for (let index = list.length - 1; index >= 0; index--) {
      const s = list[index];
      for (const child of childStatementLists(s)) cleanup(child);
      if (!removable.has(s) || reads.has(written(s)!)) continue;
      if (s instanceof VariableDeclNode && remaining.has(s.name)) {
        s.initializer = undefined;
      } else list.splice(index, 1);
    }
  }
  cleanup(fn.body.statements);
}
