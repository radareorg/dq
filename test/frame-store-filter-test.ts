import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  GotoNode,
  IfNode,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
const r: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(r, s);
const plus = (name: string) =>
  new BinaryExpr(r, BinaryOperator.Add, v(name), new ConstExpr(r, 16));
for (
  const mode of [
    "argument",
    "frame",
    "incoming",
    "stack",
    "link",
    "zero",
    "reset",
    "nested",
    "skip",
    "offset",
  ]
) {
  const base = mode === "stack"
    ? "rsp"
    : mode === "link"
    ? "lr"
    : mode === "zero"
    ? "xzr"
    : "rbp";
  const setup = new AssignmentNode(
    r,
    v(base),
    mode === "offset" ? plus("rsp") : v(mode === "argument" ? "arg" : "rsp"),
  );
  const store = new AssignmentNode(
    r,
    new MemExpr(r, plus(base)),
    new ConstExpr(r, 1),
  );
  const assign = new AssignmentNode(r, v(base), v("arg"));
  const list: AstNode[] = [];
  if (mode === "skip") list.push(new GotoNode(r, 12));
  if (!["incoming", "stack", "link", "zero"].includes(mode)) list.push(setup);
  if (mode === "reset") list.push(assign);
  if (mode === "nested") {
    list.push(new IfNode(r, v("x"), new BlockNode(r, [assign])));
  }
  list.push(store);
  const filtered = new PrologueEpilogueFilter(new ArchModel()).filter(list);
  if (
    filtered.includes(store) === ["frame", "stack", "offset"].includes(mode)
  ) throw Error(mode);
}
console.log("PASS keep stores through non-frame uses of special registers");
