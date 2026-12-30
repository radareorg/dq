import { containsCall, someAst } from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  IfNode,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// Copy propagation can leave a single machine load shared by several
// comparisons. A grouped case evaluates the selector exactly once. Never
// merge two independently decoded loads, even at the same address.
export function recoverSelectorCases(list: AstNode[]) {
  let i = list.length - 1;
  while (i >= 0 && !(list[i] instanceof IfNode)) i--;
  const guard = list[i];
  if (
    !(guard instanceof IfNode) || guard.elseBlock ||
    !(guard.condition instanceof BinaryExpr)
  ) return;
  const test = guard.condition;
  const match = test.op === BinaryOperator.LogOr;
  if (!match && test.op !== BinaryOperator.LogAnd) return;
  const comparisons: BinaryExpr[] = [];
  const pending = [test];
  while (pending.length) {
    const part = pending.pop()!;
    if (part.op === test.op) {
      if (
        !(part.left instanceof BinaryExpr && part.right instanceof BinaryExpr)
      ) return;
      pending.push(part.right, part.left);
    } else if (
      part.op === (match ? BinaryOperator.Eq : BinaryOperator.Ne) &&
      !part.floating && !part.floatCompareBits
    ) {
      comparisons.push(part);
    } else return;
  }
  const value = comparisons[0].left;
  const type = value.typeInfo;
  if (
    !type || type.isPointer || !/^u?int(8|16|32|64)_t$/.test(type.name) ||
    !someAst(value, (n) => n instanceof MemExpr) || containsCall(value)
  ) return;
  const labels = new Set<number>();
  for (const { left, right } of comparisons) {
    if (
      left !== value || !(right instanceof ConstExpr) ||
      typeof right.value !== "number" ||
      !Number.isInteger(right.value) || right.value < 0 ||
      right.value > 0x7fffffff ||
      labels.has(right.value)
    ) return;
    labels.add(right.value);
  }
  const after = list.slice(i + 1);
  function returns(nodes: AstNode[]) {
    const end = nodes.at(-1);
    return end instanceof ReturnNode && !end.synthetic &&
      !end.flowUnreachable &&
      nodes.slice(0, -1).every((n) => n instanceof AssignmentNode);
  }
  if (!returns(guard.thenBlock.statements) || !returns(after)) return;
  const rest = new BlockNode([
    after[0].addrRange[0],
    after.at(-1)!.addrRange[1],
  ], after);
  const cases = Array.from(labels, (label, index) =>
    new SwitchCase(
      comparisons[index].addrRange,
      label,
      index + 1 === labels.size
        ? (match ? guard.thenBlock : rest)
        : new BlockNode(comparisons[index].addrRange, []),
    ));
  const other = match ? rest : guard.thenBlock;
  cases.push(new SwitchCase(other.addrRange, "default", other));
  list.splice(
    i,
    list.length - i,
    new SwitchNode([guard.addrRange[0], rest.addrRange[1]], value, cases),
  );
}
