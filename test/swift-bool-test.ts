import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { recoverSwiftBools } from "../src/semantics/SwiftBool.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
const r: [number, number] = [0, 4],
  c = (n: number) => new ConstExpr(r, n),
  ref = (name: string) => new VarRefExpr(r, name);
function render(name: string) {
  const select = new ConditionalExpr(
    r,
    new BinaryExpr(r, BinaryOperator.Eq, ref("x"), c(2)),
    c(2),
    new ConditionalExpr(
      r,
      new BinaryExpr(r, BinaryOperator.Lt, ref("a"), ref("b")),
      c(1),
      c(0),
    ),
  );
  const f = new FunctionNode(
    r,
    "test",
    { parameters: [], returnType: { name } } as any,
    new BlockNode(r, [
      new AssignmentNode(r, ref("x0"), select),
      new ReturnNode(r, ref("x0")),
    ]),
  );
  recoverSwiftBools(f, []);
  return new SwiftCodeGenerator().generateFunction(f);
}
if (!render("Bool?").includes("? nil : (a < b)")) throw Error(render("Bool?"));
if (render("Int").includes("nil") || render("Bool").includes("nil")) {
  throw Error("untyped nil");
}
