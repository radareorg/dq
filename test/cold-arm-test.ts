import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  BlockNode,
  CallExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { IfElseSynthesizer } from "../src/structurer/IfElseSynthesizer.ts";

const arch = new ArchModel();
const jump = (target: number) =>
  new AssignExpression(
    new RegisterExpression(new IRRegister("pc", 64)),
    new ConstantExpression(new IRConstant(target, 64)),
  );
function example() {
  const fn = new IRFunction("example", 0);
  const branch = new IRInstruction(
    0,
    4,
    IROpcode.CJmp,
    [],
    new ConditionalEffectExpression(
      new RegisterExpression(new IRRegister("zf", 1)),
      [jump(20)],
    ),
  );
  branch.jump = 20;
  branch.fail = 4;
  const back = new IRInstruction(24, 28, IROpcode.Jmp, [], jump(4));
  back.jump = 4;
  fn.addInstruction(branch, 0);
  fn.addInstruction(new IRInstruction(4, 8, IROpcode.Assign), 4);
  fn.addInstruction(new IRInstruction(8, 12, IROpcode.Call), 4);
  fn.addInstruction(new IRInstruction(12, 16, IROpcode.Ret), 4);
  fn.addInstruction(new IRInstruction(20, 24, IROpcode.Call), 20);
  fn.addInstruction(back, 20);
  fn.addEdge(0, 20);
  fn.addEdge(0, 4);
  fn.addEdge(20, 4);
  const condition = new VarRefExpr([0, 4], "condition");
  const guard = new IfNode(
    [0, 4],
    condition,
    new BlockNode([0, 4], [new GotoNode([0, 4], 20)]),
  );
  const common = new ExprStmtNode([8, 12], new CallExpr([8, 12], "finish", []));
  const extra = new ExprStmtNode(
    [20, 24],
    new CallExpr([20, 24], "prepare", []),
  );
  const stmts = [
    guard,
    common,
    new ReturnNode([12, 16]),
    extra,
    new GotoNode([24, 28], 4),
  ];
  return { fn, guard, condition, common, extra, stmts, back };
}
const synth = new IfElseSynthesizer();
const good = example();
if (
  !synth.recoverColdArm(good.stmts, good.fn, arch) ||
  good.guard.condition !== good.condition ||
  good.guard.thenBlock.statements[0] !== good.extra ||
  good.stmts.length !== 3 || good.stmts[1] !== good.common
) throw new Error("expected a single shared continuation");
const negative: Record<string, (x: ReturnType<typeof example>) => void> = {
  extraEntry: (x) => x.fn.addEdge(32, 20),
  otherReturn: (x) => x.fn.addEdge(32, 4),
  wrongEdge: (x) => x.back.jump = 8,
  entersMiddle: (x) => x.stmts[4] = new GotoNode([24, 28], 8),
  outside: (x) => x.stmts.unshift(new GotoNode([0, 0], 24)),
  unrelated: (x) => x.common.addrRange = [17, 19],
};
for (const [kind, change] of Object.entries(negative)) {
  const x = example();
  change(x);
  if (synth.recoverColdArm(x.stmts, x.fn, arch)) {
    throw new Error("unsafe cold arm: " + kind);
  }
}
