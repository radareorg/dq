import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { foldStackProtector } from "../src/structurer/StackProtector.ts";

const arch = ArchModel.fromRadare2({
  getRegisterProfile: () => ({
    reg_info: ["x8", "x9", "x10"].map((name) => ({ name, size: 64 })),
    alias_info: [],
  }),
});
const r: [number, number] = [1, 2];
const v = (s: string) => new VarRefExpr(r, s);
const assign = (s: string, val: AstNode) => new AssignmentNode(r, v(s), val);
const load = (
  s: string,
) => [
  assign(s, new MemExpr(r, v("reloc.__stack_chk_guard"))),
  assign(s, new MemExpr(r, v(s))),
];
function example(
  result: string,
  check = BinaryOperator.Eq,
  extra: AstNode[] = [],
) {
  const stmts = [
    new VariableDeclNode(r, "slot", { name: "int64_t" }),
    ...load("x10"),
    assign("slot", v("x10")),
    assign("x10", new ConstExpr(r, 1)),
    ...extra,
    assign("x8", v("slot")),
    ...load("x9"),
    new IfNode(
      r,
      new BinaryExpr(r, check, v("x9"), v("x8")),
      new BlockNode(r, [new ReturnNode(r, v(result))]),
    ),
    new ExprStmtNode(r, new CallExpr(r, "__stack_chk_fail", [])),
  ];
  foldStackProtector(stmts, arch);
  return stmts[stmts.length - 1] instanceof ReturnNode;
}
if (
  !example("x10") || example("x9") || example("x10", BinaryOperator.Ne) ||
  example("x10", BinaryOperator.Eq, [assign("slot", v("x10"))])
) throw Error("unsafe stack protector fold");
