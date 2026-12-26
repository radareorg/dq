import { ast, query } from "../src/api/index.ts";

const range: [number, number] = [1, 2];
const variable = new ast.VarRefExpr(range, "p");
const load = new ast.MemExpr(range, variable);
const zero = new ast.ConstExpr(range, 0);
const nested = new ast.CallExpr(range, "f", [load, zero]);
const outer = new ast.CallExpr(range, "f", [
  nested,
  new ast.ConstExpr(range, "0"),
]);
const indirect = new ast.CallExpr(range, "f", []);
indirect.callee = new ast.VarRefExpr(range, "fp");
const store = new ast.AssignmentNode(range, variable, outer);
const ret = new ast.ReturnNode(range, indirect);
const loop = new ast.LoopNode(range, ast.LoopType.While);
loop.body.statements.push(store, ret);

function expect(actual: ast.AstNode[], ...nodes: ast.AstNode[]) {
  if (
    actual.length !== nodes.length ||
    actual.some((node, i) => node !== nodes[i])
  ) {
    throw Error("unexpected query matches or order: " + actual);
  }
}
expect(query.calls(loop), outer, nested, indirect);
expect(query.calls(loop, "f"), outer, nested);
expect(query.calls(loop, "F"));
expect(query.constants(loop, 0), zero);
expect(query.variables(loop, "p"), variable, variable);
expect(query.assignments(loop.body.statements), store);
expect(query.memory(loop), load);
expect(query.loops(loop), loop);
expect(query.returns(loop), ret);
expect(query.calls([]));
