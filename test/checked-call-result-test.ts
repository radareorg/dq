import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { recoverCheckedCallResults } from "../src/semantics/CheckedCallResult.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "w0", "x1"].map((name, i) => ({
    name,
    size: name === "w0" ? 32 : 64,
    offset: i === 2 ? 64 : 0,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "A0", reg: "x0" }],
});
function sample(
  mode: "normal" | "jump" | "overwrite" | "narrow" | "zero" | "unknown",
) {
  const ir = new IRFunction("test", 4);
  const a = new IRBasicBlock(4), b = new IRBasicBlock(12);
  ir.basicBlocks.set(4, a);
  ir.basicBlocks.set(12, b);
  a.addSuccessor(b);
  if (mode === "jump") new IRBasicBlock(32).addSuccessor(b);
  const zero = mode === "zero", narrow = mode === "narrow" || zero;
  const reg = new IRRegister(narrow ? "w0" : "x0", narrow ? 32 : 64);
  a.addInstruction(new IRInstruction(4, 8, IROpcode.Call));
  const branch = new IRInstruction(
    8,
    12,
    IROpcode.CJmp,
    [reg],
    undefined,
    undefined,
    zero ? "cbnz" : "cbz",
  );
  branch.jump = 24;
  branch.fail = 12;
  a.addInstruction(branch);
  const dst = mode === "overwrite" ? "w0" : "x1";
  b.addInstruction(
    new IRInstruction(
      12,
      16,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister(dst, dst === "w0" ? 32 : 64)),
        new ConstantExpression(new IRConstant(12, 64)),
      ),
    ),
  );
  b.addInstruction(new IRInstruction(16, 20, IROpcode.Call));
  const call = new CallExpr([4, 8], "source", []);
  const consumer = new CallExpr([16, 20], "sink", []);
  consumer.argumentStorage = ["x0"];
  if (mode !== "unknown") {
    consumer.parameterTypes = [
      zero ? TypeInfo.integer(32) : new TypeInfo("char *", 64, true),
    ];
  }
  const test = new BinaryExpr(
    [8, 12],
    zero ? BinaryOperator.Ne : BinaryOperator.Eq,
    call,
    new ConstExpr([8, 12], 0),
  );
  const list: AstNode[] = [
    new ExprStmtNode([4, 8], call),
    new IfNode(
      [8, 12],
      test,
      new BlockNode([8, 12], [new GotoNode([8, 12], 24)]),
    ),
    new AssignmentNode(
      [12, 16],
      new VarRefExpr([12, 16], dst),
      new ConstExpr([12, 16], 12),
    ),
    new ExprStmtNode([16, 20], consumer),
  ];
  const fn = new FunctionNode([4, 24], "test", {
    kind: TypeKind.Function,
    name: "test",
    parameters: [],
    returnType: TypeInfo.integer(32),
  }, new BlockNode([4, 24], list));
  recoverCheckedCallResults(fn, ir, arch);
  return { list, consumer, test };
}
const { list, consumer, test } = sample("normal");
if (
  !(list[0] instanceof VariableDeclNode) ||
  !(test.left instanceof VarRefExpr) ||
  list[0].name !== test.left.name ||
  consumer.args[0]?.toString() !== test.left.name ||
  list.filter((s) => s.toString().includes("source(")).length !== 1
) throw Error("checked result must be evaluated once");
if (sample("zero").consumer.args[0]?.toString() !== "0") {
  throw Error("missing zero on cbnz fallthrough");
}
for (const mode of ["jump", "overwrite", "narrow", "unknown"] as const) {
  if (sample(mode).consumer.args.length) {
    throw Error("unproven call argument: " + mode);
  }
}
