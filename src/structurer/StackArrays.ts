import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  ConstExpr,
  LoopNode,
  LoopType,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { countAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";

function name(n?: AstNode) {
  return n instanceof VarRefExpr ? n.name : undefined;
}

function bound(loop: LoopNode, variable: string) {
  const test = loop.condition;
  if (
    test instanceof BinaryExpr && test.op === "!=" &&
    name(test.left) === variable &&
    test.right instanceof ConstExpr && typeof test.right.value === "number"
  ) return test.right.value;
}

function step(stmt: AstNode | undefined, variable: string) {
  if (
    !(stmt instanceof AssignmentNode) || name(stmt.target) !== variable ||
    !(stmt.value instanceof BinaryExpr) || stmt.value.op !== "+" ||
    name(stmt.value.left) !== variable ||
    !(stmt.value.right instanceof ConstExpr)
  ) return;
  return Number(stmt.value.right.value);
}

function startsAtZero(stmt: AstNode | undefined, variable: string) {
  return stmt instanceof AssignmentNode && name(stmt.target) === variable &&
    stmt.value instanceof ConstExpr && Number(stmt.value.value) === 0;
}

// A row pointer advances by exactly the byte span of the inner loop.
// Require a full contiguous write, a counted outer loop and a stack slot
// used solely by address. Keep explicit source and debug types intact.
export function recoverStackArrays(stmts: AstNode[]): void {
  for (let i = 1; i < stmts.length; i++) {
    const outer = stmts[i], base = stmts[i - 1];
    if (
      !(outer instanceof LoopNode) || outer.loopType !== LoopType.DoWhile ||
      !(outer.condition instanceof BinaryExpr) ||
      !(base instanceof AssignmentNode) ||
      !(base.value instanceof UnaryExpr) || base.value.op !== "&"
    ) continue;
    const ptr = name(base.target),
      slot = name(base.value.operand),
      row = name(outer.condition.left);
    if (!ptr || !slot || !row || row === ptr) continue;
    const decl = stmts.find((s) =>
      s instanceof VariableDeclNode && s.name === slot
    );
    if (
      !(decl instanceof VariableDeclNode) || !decl.weakType ||
      decl.initializer || decl.typeInfo.isArray
    ) continue;
    const rows = bound(outer, row);
    const body = outer.body.statements;
    const inner = body.find((s) => s instanceof LoopNode);
    if (
      !rows || rows < 1 || !(inner instanceof LoopNode) ||
      inner.loopType !== LoopType.For ||
      !(inner.condition instanceof BinaryExpr) || body.some((s) =>
        s !== inner && !(s instanceof AssignmentNode)
      )
    ) continue;
    const col = name(inner.condition.left);
    if (
      !col || col === row || col === ptr || !startsAtZero(inner.init, col)
    ) continue;
    const stride = bound(inner, col), width = step(inner.iter, col);
    if (
      !stride || stride < 1 || !width || ![1, 2, 4, 8].includes(width) ||
      stride % width ||
      rows * stride > 0x100000 || step(body[body.length - 1], ptr) !== stride ||
      !body.some((s) => step(s, row) === 1)
    ) continue;
    const before = stmts.slice(0, i - 1).reverse().find((s) =>
      !(s instanceof AssignmentNode) || name(s.target) === row
    );
    if (
      !startsAtZero(before, row) ||
      inner.body.statements.some((s) => !(s instanceof AssignmentNode))
    ) continue;
    const store = inner.body.statements.find((s) =>
      s instanceof AssignmentNode && s.target instanceof MemExpr
    );
    if (
      !(store instanceof AssignmentNode) ||
      !(store.target instanceof MemExpr) ||
      store.target.typeInfo?.size !== width * 8 ||
      !(store.target.expr instanceof BinaryExpr) ||
      store.target.expr.op !== "+"
    ) continue;
    const terms = [name(store.target.expr.left), name(store.target.expr.right)];
    const writes = (nodes: AstNode[], variable: string) =>
      countAst(nodes, (n) =>
        n instanceof AssignmentNode && name(n.target) === variable);
    if (
      !terms.includes(ptr) || !terms.includes(col) ||
      writes(body, row) !== 1 || writes(body, ptr) !== 1 ||
      writes(inner.body.statements, col) !== 0 ||
      countAst(stmts, (n) =>
          name(n) === slot) !==
        countAst(
          stmts,
          (n) =>
            n instanceof UnaryExpr && n.op === "&" && name(n.operand) === slot,
        )
    ) {
      continue;
    }
    const element = TypeInfo.integer(width * 8, false),
      length = rows * stride / width;
    decl.typeInfo = new TypeInfo(
      element.name + "[" + length + "]",
      rows * stride * 8,
      false,
      true,
      length,
      element,
    );
    decl.weakType = false;
  }
}
