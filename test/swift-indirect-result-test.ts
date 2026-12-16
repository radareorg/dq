import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverSwiftIndirectResult } from "../src/semantics/SwiftIndirectResult.ts";
const r: [number, number] = [0, 4],
  v = (name: string) => new VarRefExpr(r, name);
function candidate(offset: number, partial = false) {
  const init = () =>
    new BlockNode(r, [
      new AssignmentNode(
        r,
        v("x9"),
        new MemExpr(
          r,
          new BinaryExpr(
            r,
            BinaryOperator.Add,
            v("x23"),
            new ConstExpr(r, offset),
          ),
        ),
      ),
      new ExprStmtNode(
        r,
        new CallExpr(r, "x9", [v("slot"), v("src"), v("meta")]),
      ),
    ]);
  return new FunctionNode(
    r,
    "date",
    { parameters: [], returnType: { name: "int" } } as any,
    new BlockNode(r, [
      new VariableDeclNode(r, "slot", TypeInfo.integer(64) as any, v("x8")),
      new IfNode(r, v("some"), init(), partial ? undefined : init()),
      new ReturnNode(r, v("x0")),
    ]),
  );
}
const good = candidate(32);
if (
  !recoverSwiftIndirectResult(good, "Date", "x8") ||
  good.signature.indirectResultStorage !== "x8" ||
  !good.body.toString().includes("return result;") ||
  good.signature.returnType.name !== "Date"
) throw Error(good.body.toString());
if (
  recoverSwiftIndirectResult(candidate(8), "Date", "x8") ||
  recoverSwiftIndirectResult(candidate(32, true), "Date", "x8") ||
  recoverSwiftIndirectResult(candidate(32), "Int", "x8")
) throw Error("unproven initialization");
