import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverBooleanReturns } from "../src/structurer/BooleanReturn.ts";
const r: [number, number] = [4, 8];
const v = (name = "x") => new VarRefExpr(r, name);
const c = (n: number) => new ConstExpr(r, n);
const condition = (s: string) =>
  new BinaryExpr(r, BinaryOperator.Ne, new CallExpr(r, s, []), c(0));
const block = (...nodes: AstNode[]) => new BlockNode(r, nodes);
const type = TypeInfo.integer(32);
function test(mode: string, expected?: string) {
  const set = (n: number) => new AssignmentNode(r, v(), c(n));
  const a = set(1), b = set(0);
  if (mode === "different") a.target = v("y");
  if (mode === "indirect") a.indirectStore = true;
  if (mode === "other") a.value = c(3);
  const nested = new IfNode(r, condition("second"), block(a), block(b));
  if (mode === "effect") nested.thenBlock.statements.push(set(0));
  if (mode === "missing") nested.elseBlock = undefined;
  const alt = set(mode.includes("or") ? 1 : 0);
  const branch = mode.startsWith("reverse")
    ? new IfNode(r, condition("first"), block(alt), block(nested))
    : new IfNode(r, condition("first"), block(nested), block(alt));
  const ret = new ReturnNode(r, v());
  if (mode === "unknown") ret.markUnknownValue();
  const local = new VariableDeclNode(
    r,
    "x",
    mode === "volatile" ? new TypeInfo("volatile int", 32) : type,
  );
  const body = block(local, branch, ret);
  if (mode === "escape") {
    body.statements.unshift(
      new AssignmentNode(
        r,
        v("p"),
        new UnaryExpr(r, UnaryOperator.AddressOf, v()),
      ),
    );
  }
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: [],
    returnType: type,
  }, body);
  const before = body.toString();
  recoverBooleanReturns(fn);
  if (
    expected
      ? ret.expr?.toString() !== expected || body.statements.includes(branch)
      : body.toString() !== before
  ) throw Error(mode + " " + body.toString());
}
test("and", "((first() != 0) && (second() != 0))");
test("or", "((first() == 0) || (second() != 0))");
test("reverse and", "((first() == 0) && (second() != 0))");
test("reverse or", "((first() != 0) || (second() != 0))");
for (
  const mode of [
    "different",
    "indirect",
    "other",
    "effect",
    "missing",
    "unknown",
    "volatile",
    "escape",
  ]
) test(mode);
console.log("PASS short-circuit return trees and blocked transformations");
