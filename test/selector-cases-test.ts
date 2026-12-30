import {
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  IfNode,
  MemExpr,
  ReturnNode,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverSelectorCases } from "../src/structurer/SelectorCases.ts";

const r: [number, number] = [10, 12];
const c = (x: number) => new ConstExpr(r, x);
const load = () =>
  new MemExpr(r, new VarRefExpr(r, "status"), TypeInfo.integer(8, false));
for (
  const mode of [
    "equal",
    "unequal",
    "reloaded",
    "mixed",
    "duplicate",
    "live",
    "float",
    "many",
  ]
) {
  const selector = load();
  const eq = mode === "equal";
  const op = eq ? Op.Eq : Op.Ne;
  const first = new BinaryExpr(r, op, selector, c(3));
  const second = new BinaryExpr(
    r,
    mode === "mixed" ? Op.Eq : op,
    mode === "reloaded" ? load() : selector,
    c(mode === "duplicate" ? 3 : 7),
  );
  if (mode === "float") first.floating = true;
  let condition = new BinaryExpr(r, eq ? Op.LogOr : Op.LogAnd, first, second);
  if (mode === "many") {
    condition = new BinaryExpr(
      r,
      Op.LogAnd,
      condition,
      new BinaryExpr(r, op, selector, c(9)),
    );
  }
  const yes = new ReturnNode(r, c(5)), no = new ReturnNode(r, c(4));
  const branch = new IfNode(r, condition, new BlockNode(r, [yes]));
  const list: AstNode[] = [branch];
  if (mode !== "live") list.push(no);
  recoverSelectorCases(list);
  if (!["equal", "unequal", "many"].includes(mode)) {
    if (list[0] !== branch) throw Error(mode);
    continue;
  }
  const sw = list[0];
  if (
    list.length !== 1 || !(sw instanceof SwitchNode) || sw.expr !== selector ||
    sw.cases.map((a) => a.label).join() !==
      (mode === "many" ? "3,7,9,default" : "3,7,default") ||
    sw.cases.slice(0, -2).some((a) => a.body.statements.length) ||
    sw.cases.at(-2)?.body.statements[0] !== (eq ? yes : no) ||
    sw.cases.at(-1)?.body.statements[0] !== (eq ? no : yes)
  ) throw Error(mode);
}
console.log("PASS grouped cases read one shared selector once");
