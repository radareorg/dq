import { variableReadNames } from "../src/ast/AstTraversal.ts";
import {
  BinaryExpr,
  BlockNode,
  cloneAst,
  ConstExpr,
  IfNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

const r: [number, number] = [4, 8];
const ref = (name: string) => new VarRefExpr(r, name);
const body = new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 1))]);
const first = new SwitchCase(r, ".point", body);
first.swiftPattern = {
  name: "point",
  fields: [{ label: "x", value: "left" }, { label: "y", value: "_" }],
};
first.whereCondition = new BinaryExpr(
  r,
  BinaryOperator.Gt,
  ref("left"),
  new ConstExpr(r, 0),
);
const next = new SwitchCase(r, ".point", body);
next.swiftPattern = { name: "point", fields: [] };
const nested = new SwitchCase(r, ".item", body);
nested.swiftPattern = {
  name: "item",
  fields: [{ value: { name: "none", fields: [] } }],
};
const sw = new SwitchNode(r, ref("input"), [first, next, nested]);
sw.exhaustive = true;
const renderer = new SwiftCodeGenerator();
const code = renderer.generateStatement(cloneAst(sw), 0);
if (!variableReadNames(sw).has("left")) throw Error("missing guard read");
if (
  !code.includes("case let .point(x: left, y: _) where (left > 0):") ||
  !code.includes("case .point:") || !code.includes("case .item(.none):") ||
  code.includes("fallthrough")
) throw Error(code);
const conditional = new IfNode(r, ref("input"), body);
conditional.swiftPattern = {
  name: "item",
  fields: [{ value: { name: "some", fields: [{ value: "inner" }] } }],
};
const matched = renderer.generateStatement(conditional, 0);
if (!matched.startsWith("if case let .item(.some(inner)) = input {")) {
  throw Error(matched);
}
