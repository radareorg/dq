import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsStateBarrier,
  forEachStatementList,
  localFacts,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
} from "../ast/AstTraversal.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

import { rustNonZeroOption } from "./RustTypes.ts";
import { booleanValue } from "../ast/Condition.ts";
import type { NativeSourcePrototype } from "../r2/NativePrototype.ts";
import { TypeInfo } from "../ir/Operands.ts";

export function rustMethod(
  base: ExprNode,
  name: string,
  params: ExprNode[] = [],
) {
  const call = new CallExpr(base.addrRange, name, params);
  call.callee = new MemberAccessExpr(base.addrRange, base, name);
  return call;
}

// Only thin references and NonZero integers have a proven zero niche here.
// A normal Option<T> may store a separate discriminant and payload.
export function recoverRustValues(
  fn: FunctionNode,
  source: NativeSourcePrototype,
  nameAt?: (addr: number) => string | undefined,
) {
  const options = new Map(
    source.args.filter((a) =>
      (/^Option<&[iu](?:32|64)>$/.test(a.type) || rustNonZeroOption(a.type)) &&
      fn.signature.parameters.some((p) =>
        p.name === a.name && p.type.name === a.type
      )
    ).map((a) => [a.name, a.type]),
  );
  if (!options.size && !nameAt) return;
  if (options.size) {
    const { assigned, addressTaken, declarations } = localFacts(fn.body);
    for (const name of options.keys()) {
      if (
        assigned.has(name) || addressTaken.has(name) || declarations.has(name)
      ) options.delete(name);
    }
    splitOptionResult(fn, options, source.ret);
  }
  rewriteExpressions(fn.body, (expr) => {
    // A Mach-O linker prefix is not part of the Rust identifier. Check
    // the linked prototype before changing a leading underscore.
    if (
      expr instanceof CallExpr && !expr.callee &&
      expr.targetAddr !== undefined &&
      expr.func.startsWith("_") &&
      nameAt?.(expr.targetAddr) === expr.func.slice(1)
    ) {
      expr.func = expr.func.slice(1);
    }
    if (
      !options.size ||
      !(expr instanceof BinaryExpr) || expr.floating || expr.floatCompareBits ||
      (expr.op !== "==" && expr.op !== "!=")
    ) return expr;
    const value = booleanValue(expr.right) === false
      ? expr.left
      : booleanValue(expr.left) === false
      ? expr.right
      : undefined;
    if (
      !(value instanceof VarRefExpr) || !value.typeInfo ||
      options.get(value.name) !== value.typeInfo.name
    ) return expr;
    const test = rustMethod(value, expr.op === "==" ? "is_none" : "is_some");
    test.addrRange = expr.addrRange;
    test.typeInfo = TypeInfo.boolean();
    test.callKind = "pure-intrinsic";
    return test;
  });
}

function splitOptionResult(
  fn: FunctionNode,
  options: Map<string, string>,
  ret: string,
) {
  // A NonZero option and a scalar result can occupy the same register.
  // The untouched path returns the None representation (integer zero).
  const [slot, branch, result, extra] = fn.body.statements;
  if (
    !extra && slot instanceof VariableDeclNode && slot.weakType &&
    slot.initializer instanceof VarRefExpr && branch instanceof IfNode &&
    !branch.elseBlock && result instanceof ReturnNode &&
    result.expr instanceof VarRefExpr && result.expr.name === slot.name
  ) {
    const input = slot.initializer, test = branch.condition;
    const type = options.get(input.name);
    const [write, more] = branch.thenBlock.statements;
    if (
      type && input.typeInfo?.name === type &&
      rustNonZeroOption(type) === ret && slot.typeInfo.name === type &&
      test instanceof BinaryExpr && test.op === "!=" && !test.floating &&
      !test.floatCompareBits &&
      test.left instanceof VarRefExpr && test.left.name === slot.name &&
      booleanValue(test.right) === false &&
      !more && write instanceof AssignmentNode &&
      write.target instanceof VarRefExpr &&
      write.target.name === slot.name && !someAst(write.value, (n) =>
        n instanceof VarRefExpr && n.name === slot.name)
    ) {
      test.left = input;
      branch.thenBlock.statements = [
        new ReturnNode(write.addrRange, write.value),
      ];
      result.expr = new ConstExpr(result.addrRange, 0);
      fn.body.statements.shift();
    }
  }
}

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
        update.value.typeInfo?.name !== initializer.typeInfo?.name ||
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
            !["typeInfo", "addrRange", "signature"].includes(key) &&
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
        initializer.typeInfo,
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
