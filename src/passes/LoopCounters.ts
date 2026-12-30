import {
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  TupleAssignmentNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsStateBarrier,
  forEachStatementList,
  isFunctionExit,
  localFacts,
  someAst,
  variableNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import { literal, low, scalar } from "./IntegerViews.ts";

// A counter used only in the successful arm of an entry check can be
// initialized at its declaration. Nothing on the failed path observes it.
export function recoverLoopCounters(
  fn: FunctionNode,
  preserved: (name: string) => boolean,
) {
  const body = fn.body.statements;
  const guard = body.at(-1);
  if (
    !(guard instanceof IfNode) || !guard.elseBlock ||
    containsStateBarrier(body) ||
    someAst(body, (n) =>
      n.kind === AstKind.Goto || n.kind === AstKind.Label ||
      n instanceof CallExpr && n.branchTargets !== undefined)
  ) return;
  const [failure, success] =
    isFunctionExit(guard.thenBlock.statements.at(-1)) &&
      !guard.thenBlock.statements.some((n) => n instanceof LoopNode)
      ? [guard.thenBlock, guard.elseBlock]
      : [guard.elseBlock, guard.thenBlock];
  if (!isFunctionExit(failure.statements.at(-1))) return;
  const arm = success.statements;
  const header = arm.findIndex((n) => n instanceof LoopNode);
  if (header <= 0) return;
  const loop = arm[header] as LoopNode;
  const facts = localFacts(body);
  for (const init of arm.slice(0, header)) {
    if (
      !(init instanceof AssignmentNode) || init.indirectStore ||
      !(init.target instanceof VarRefExpr) ||
      !(init.value instanceof ConstExpr) ||
      literal(init.value) !== 0n
    ) continue;
    const name = init.target.name;
    const decl = facts.declarations.get(name);
    if (
      !decl || decl.initializer || !body.includes(decl) ||
      !preserved(name) || facts.addressTaken.has(name) ||
      fn.signature.parameters.some((p) => p.name === name) ||
      variableNames([
        ...body.slice(0, -1),
        guard.condition,
        failure,
        ...arm.slice(0, arm.indexOf(init)),
      ]).has(name)
    ) continue;
    const type = scalar(decl.typeInfo);
    if (!type || type.category !== "integer" || !type.bits) continue;
    let invalid = false;
    const steps = new Set<AssignmentNode>();
    walkAst(body, (n, parent, key) => {
      if (n instanceof VariableDeclNode && n !== decl && n.name === name) {
        invalid = true;
      }
      if (!(n instanceof VarRefExpr) || n.name !== name || parent === init) {
        return;
      }
      if (
        key === "iterationVariable" || parent instanceof TupleAssignmentNode
      ) invalid = true;
      if (!(parent instanceof AssignmentNode) || parent.target !== n) return;
      const update = parent.value instanceof BinaryExpr &&
        low(parent.value, type.bits);
      if (
        parent.indirectStore || !(update instanceof BinaryExpr) ||
        update.op !== "+" || update.floating ||
        !(update.left instanceof VarRefExpr) || update.left.name !== name ||
        literal(update.right) !== 1n
      ) invalid = true;
      else steps.add(parent);
    });
    if (
      invalid ||
      !someAst(loop.body, (n) => n instanceof AssignmentNode && steps.has(n))
    ) continue;
    decl.initializer = init.value;
    decl.addrRange = init.addrRange;
    arm.splice(arm.indexOf(init), 1);

    // Count an item before dispatching on a secondary property if both
    // branches fall through and neither can inspect or change the count.
    const straight = (n: AstNode) =>
      (n instanceof AssignmentNode || n instanceof ExprStmtNode) &&
      !isFunctionExit(n);
    forEachStatementList(loop.body, (list) => {
      for (let i = 1; i < list.length; i++) {
        const step = list[i], branch = list[i - 1];
        if (
          step instanceof AssignmentNode && steps.has(step) &&
          branch instanceof IfNode && branch.elseBlock &&
          branch.thenBlock.statements.every(straight) &&
          branch.elseBlock.statements.every(straight) &&
          !variableNames(branch, true).has(name) &&
          !someAst(branch, (n) => n instanceof CallExpr && !!n.doesNotReturn)
        ) {
          list[i - 1] = step;
          list[i] = branch;
        }
      }
    });
  }
}
