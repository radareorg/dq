import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsStateBarrier,
  forEachStatementList,
  replaceVariableReads,
  someAst,
} from "../ast/AstTraversal.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** Coalesce a register value and its synchronized formatting spill in a loop. */
export function recoverRustLoopCopies(fn: FunctionNode, arch: ArchModel): void {
  if (
    containsStateBarrier(fn.body) ||
    someAst(fn.body, (n) => n.kind === AstKind.Goto || n.kind === AstKind.Label)
  ) return;
  const coalesced = new Map<LoopNode, string>();
  const removed = new Set<string>();
  const declarations = new Map<string, VariableDeclNode>();
  for (const node of fn.body.statements) {
    if (node instanceof VariableDeclNode) declarations.set(node.name, node);
  }
  forEachStatementList(fn.body.statements, (list) => {
    for (let i = 1; i < list.length; i++) {
      const loop = list[i];
      const seed = list[i - 1];
      if (
        !(loop instanceof LoopNode) || loop.loopType !== LoopType.DoWhile ||
        !(seed instanceof AssignmentNode) ||
        !(seed.target instanceof VarRefExpr) ||
        !(seed.value instanceof ConstExpr) || !arch.isRegister(seed.target.name)
      ) continue;
      const body = loop.body.statements;
      const [update, copy, spill] = body.slice(-3);
      if (
        !(update instanceof AssignmentNode) ||
        !(update.target instanceof VarRefExpr) ||
        !(update.value instanceof CallExpr) ||
        !(copy instanceof AssignmentNode) ||
        !(copy.target instanceof VarRefExpr) ||
        !(copy.value instanceof VarRefExpr) ||
        !(spill instanceof AssignmentNode) ||
        !(spill.target instanceof VarRefExpr) ||
        !(spill.value instanceof VarRefExpr)
      ) continue;
      const temporary = update.target.name,
        register = copy.target.name,
        local = spill.target.name;
      const initializer = declarations.get(local);
      if (
        !arch.isRegister(temporary) ||
        !arch.sameRegister(register, seed.target.name) ||
        arch.isRegister(local) ||
        copy.value.name !== temporary || spill.value.name !== temporary ||
        !(initializer?.initializer instanceof ConstExpr) ||
        initializer.initializer.value !== seed.value.value ||
        update.value.typeInfo?.name !== initializer.typeDesc?.name ||
        someAst(
          update.value,
          (n) => n instanceof VarRefExpr && n.name === temporary,
        )
      ) continue;
      const containing = fn.body.statements.findIndex((n) =>
        someAst(n, (child) => child === loop)
      );
      if (fn.body.statements.indexOf(initializer) >= containing) continue;
      const ignored = new Set([loop, seed]);
      if (
        someAst(
          fn.body,
          (n) =>
            n !== loop && n instanceof LoopNode &&
            someAst(n, (v) =>
              v instanceof VarRefExpr &&
              [temporary, register, local].includes(v.name)),
        )
      ) continue;
      const aliases = new Set([
        ...arch.aliasesOf(temporary),
        ...arch.aliasesOf(register),
      ]);
      const outside = (node: any): boolean => {
        if (ignored.has(node)) return false;
        if (
          node instanceof VariableDeclNode && aliases.has(node.name)
        ) return !!node.initializer;
        if (node instanceof VarRefExpr && aliases.has(node.name)) return true;
        if (
          node instanceof AssignmentNode && node.target instanceof VarRefExpr &&
          node.target.name === local
        ) return true;
        if (node && typeof node === "object") {
          return Object.entries(node).some(([key, value]) =>
            !["typeInfo", "typeDesc", "addrRange", "signature"].includes(key) &&
            (Array.isArray(value) ? value.some(outside) : outside(value))
          );
        }
        return false;
      };
      if (
        outside(fn.body) ||
        someAst(
          body.slice(0, -3),
          (n) =>
            n instanceof VarRefExpr && aliases.has(n.name) &&
              n.name !== register ||
            n instanceof AssignmentNode && n.target instanceof VarRefExpr &&
              [temporary, register, local].includes(n.target.name),
        )
      ) continue;
      // Do not merge a spill whose address escapes to another operation.
      if (
        someAst(
          fn.body,
          (n) =>
            n instanceof UnaryExpr && n.op === "&" &&
            someAst(n, (v) => v instanceof VarRefExpr && v.name === local),
        )
      ) continue;
      body.splice(-2);
      update.target = new VarRefExpr(
        update.target.addrRange,
        local,
        initializer.typeDesc as any,
      );
      for (const name of aliases) {
        replaceVariableReads(
          loop,
          name,
          (ref) => new VarRefExpr(ref.addrRange, local, ref.typeInfo),
        );
      }
      coalesced.set(loop, local);
      list.splice(i - 1, 1);
      i--;
      for (const name of aliases) declarations.delete(name);
      for (const name of aliases) removed.add(name);
    }
  });
  forEachStatementList(fn.body.statements, (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const node = list[i];
      if (
        node instanceof VariableDeclNode && removed.has(node.name) &&
        !someAst(
          fn.body,
          (n) => n instanceof VarRefExpr && n.name === node.name,
        )
      ) list.splice(i, 1);
      if (
        !(node instanceof IfNode) || node.elseBlock ||
        node.thenBlock.statements.length !== 1
      ) continue;
      const loop = node.thenBlock.statements[0];
      const guard = node.condition;
      if (
        !(loop instanceof LoopNode) || loop.loopType !== LoopType.DoWhile ||
        !coalesced.has(loop) ||
        !(loop.condition instanceof BinaryExpr) || loop.condition.op !== "<" ||
        !(loop.condition.left instanceof VarRefExpr) ||
        loop.condition.left.name !== coalesced.get(loop) ||
        !(loop.condition.right instanceof VarRefExpr) ||
        !(guard instanceof BinaryExpr) || !(guard.left instanceof VarRefExpr) ||
        !(guard.right instanceof ConstExpr) ||
        guard.left.name !== loop.condition.right.name
      ) continue;
      if (
        ![loop.condition.left, loop.condition.right].every((n) =>
          /^(?:u?int(?:8|16|32|64)_t|[iu](?:8|16|32|64|size))$/.test(
            n.typeInfo?.name ?? "",
          )
        )
      ) continue;
      const initial = declarations.get(loop.condition.left.name)?.initializer;
      if (
        !(initial instanceof ConstExpr) || typeof initial.value !== "number" ||
        !Number.isSafeInteger(initial.value)
      ) continue;
      const bound = guard.op === ">="
        ? initial.value + 1
        : guard.op === ">"
        ? initial.value
        : undefined;
      if (bound === undefined || guard.right.value !== bound) continue;
      loop.loopType = LoopType.While;
      list[i] = loop;
    }
  });
}
