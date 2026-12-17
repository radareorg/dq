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
import {
  AssignExpression,
  BinaryOpExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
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

function tlsExample(offset = 40, target = 20, result = "rbx") {
  const reg = new IRRegister("rax", 64);
  const guard = (disp: number) =>
    new MemoryExpression(
      new IRMemoryRef(new IRRegister("fs", 64), disp, undefined, 1, 64),
    );
  const read = new IRInstruction(
    1,
    2,
    IROpcode.Assign,
    [],
    new AssignExpression(new RegisterExpression(reg), guard(40)),
    undefined,
    "mov",
  );
  const sub = new IRInstruction(
    6,
    7,
    IROpcode.Sub,
    [],
    new AssignExpression(
      new RegisterExpression(reg),
      new BinaryOpExpression("-", new RegisterExpression(reg), guard(offset)),
    ),
    undefined,
    "sub",
  );
  const jump = new IRInstruction(
    7,
    8,
    IROpcode.CJmp,
    [],
    undefined,
    undefined,
    "jne",
  );
  jump.jump = target;
  const stmts = [
    new VariableDeclNode(r, "slot", { name: "int64_t" }),
    assign("rax", new MemExpr(r, v("fs"))),
    assign("slot", v("rax")),
    assign("rax", new ConstExpr(r, 0)),
    new AssignmentNode([5, 6], v("rax"), v("slot")),
    new IfNode(
      [7, 20],
      v("zf"),
      new BlockNode(r, [
        assign("rax", v(result)),
        new ReturnNode(r, v("rax")),
      ]),
    ),
    new ExprStmtNode([20, 25], new CallExpr(r, "__stack_chk_fail", [])),
  ];
  foldStackProtector(stmts, arch, [read, sub, jump]);
  return stmts.at(-1) instanceof ReturnNode;
}
if (
  !tlsExample() || tlsExample(32) || tlsExample(40, 18) ||
  tlsExample(40, 20, "rax")
) {
  throw Error("unsafe TLS guard fold");
}
