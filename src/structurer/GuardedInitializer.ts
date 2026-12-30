import { booleanValue } from "../ast/Condition.ts";
import {
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { localFacts, variableNames } from "../ast/AstTraversal.ts";

// A saved argument can supply the zero arm of a conditional call.
// Sink the copy to the guard, never hoist the call past other effects.
export function recoverGuardedInitializers(fn: FunctionNode) {
  const body = fn.body.statements;
  let facts: ReturnType<typeof localFacts> | undefined;
  for (let i = 1; i < body.length; i++) {
    const node = body[i];
    if (
      !(node instanceof IfNode) || node.elseBlock ||
      node.thenBlock.statements.length !== 1
    ) continue;
    const test = node.condition, set = node.thenBlock.statements[0];
    if (
      !(test instanceof BinaryExpr) || test.op !== "!=" || test.floating ||
      test.floatCompareBits ||
      !(test.left instanceof VarRefExpr) ||
      !(test.right instanceof ConstExpr) ||
      (test.right.value !== 0 && test.right.value !== 0n) ||
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof CallExpr) ||
      set.value.typeInfo?.name === "void"
    ) continue;
    const src = test.left.name, dst = set.target.name;
    const arg = fn.signature.parameters.find((p) => p.name === src);
    if (
      !arg ||
      (!arg.type.isPointer && !/^u?int(8|16|32|64)_t$/.test(arg.type.name))
    ) continue;
    facts ??= localFacts(body);
    const copy = facts.declarations.get(dst);
    if (
      !copy || !(copy.initializer instanceof VarRefExpr) ||
      copy.initializer.name !== src ||
      facts.declarations.has(src) || facts.addressTaken.has(dst) ||
      facts.addressTaken.has(src) || facts.assigned.has(src) ||
      variableNames(set.value).has(dst)
    ) continue;
    const pos = body.indexOf(copy);
    if (pos < 0 || pos >= i) continue;
    const between = body.slice(pos + 1, i);
    if (
      !between.every((n) =>
        n instanceof VariableDeclNode || n instanceof ExprStmtNode ||
        n instanceof AssignmentNode
      ) || variableNames(between, true).has(dst)
    ) continue;
    copy.initializer = new ConditionalExpr(
      node.addrRange,
      test,
      set.value,
      new ConstExpr(test.right.addrRange, 0),
      copy.typeInfo,
    );
    body[i] = copy;
    body.splice(pos, 1);
    i--;
  }
}

// A freshly declared flag can take its default at the declaration when
// only the success path has work and neither path observes an earlier value.
export function recoverFlagDefaults(fn: FunctionNode) {
  const body = fn.body.statements;
  let facts: ReturnType<typeof localFacts> | undefined;
  for (let i = 1; i < body.length; i++) {
    const node = body[i];
    if (
      !(node instanceof IfNode) || node.elseBlock?.statements.length !== 1 ||
      node.thenBlock.statements.length < 2
    ) continue;
    const fallback = node.elseBlock.statements[0];
    const arm = node.thenBlock.statements, set = arm.at(-1);
    if (
      !(fallback instanceof AssignmentNode) || fallback.indirectStore ||
      !(fallback.target instanceof VarRefExpr) ||
      booleanValue(fallback.value) !== false ||
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) ||
      set.target.name !== fallback.target.name ||
      booleanValue(set.value) !== true
    ) continue;
    const name = set.target.name;
    facts ??= localFacts(body);
    const decl = facts.declarations.get(name);
    if (
      !decl || decl.initializer || facts.addressTaken.has(name) ||
      !/^(?:bool|u?int(?:8|16|32|64)_t)$/.test(decl.typeInfo.name)
    ) continue;
    const start = body.indexOf(decl);
    if (
      start < 0 || start >= i ||
      variableNames([
        ...body.slice(start + 1, i),
        node.condition,
        ...arm.slice(0, -1),
      ], true).has(name)
    ) continue;
    decl.initializer = fallback.value;
    node.elseBlock = undefined;
  }
}
