// Regression coverage for the ESIL lift completeness contract and its AST
// boundary. Unsupported semantics must remain visible, while conditional
// effects must retain both branches.

import { EsilParser } from "../src/r2/esil.ts";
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
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const parser = new EsilParser();
const callArgRecovery = new CallArgRecovery();
const currentInsts: IRInstruction[] = [];
const exprMapper = new ExprMapper({
  currentInsts,
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => callArgRecovery.getArgRegisters(),
});
const mapper = new InstructionMapper({
  currentInsts,
  exprMapper,
  callArgRecovery,
});

const conditionalExpr = parser.parse(
  "zf,?{,1,rax,=,}{,2,rax,=,}",
);
const conditionalInst = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.CJmp,
  [],
  conditionalExpr,
);
currentInsts.push(conditionalInst);
const conditionalStmt = mapper.mapInstruction(conditionalInst);
assert(
  "conditional ESIL maps to an if with both effect branches",
  conditionalExpr instanceof ConditionalEffectExpression &&
    conditionalStmt instanceof IfNode &&
    conditionalStmt.thenBlock.statements[0] instanceof AssignmentNode &&
    conditionalStmt.elseBlock?.statements[0] instanceof AssignmentNode,
);

const cilBranch = new IRInstruction(
  0x1004,
  0x1006,
  IROpcode.CJmp,
  [],
  parser.parse("8,sp,+="),
);
(cilBranch as any).jump = 0x1100;
(cilBranch as any).cilCondition = new BinaryExpr(
  [0x1004, 0x1006],
  BinaryOperator.Ne,
  new VarRefExpr([0x1004, 0x1006], "l0"),
  new ConstExpr([0x1004, 0x1006], 0),
);
currentInsts.push(cilBranch);
const cilStmt = mapper.mapInstruction(cilBranch) as IfNode;
assert(
  "CIL conditions survive the trailing evaluation-stack pop",
  cilStmt instanceof IfNode &&
    cilStmt.thenBlock instanceof BlockNode &&
    cilStmt.thenBlock.statements[0] instanceof GotoNode &&
    (cilStmt.thenBlock.statements[0] as GotoNode).target === 0x1100,
);

const unknownLift = parser.liftAll("1,rax,=,0,GOTO");
const unknownInst = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Invalid,
  [],
  unknownLift.effects[0],
);
currentInsts.push(unknownInst);
const unknownStmt = mapper.mapInstruction(unknownInst);
assert(
  "unknown machine effect remains a visible pseudo-call in the AST",
  unknownLift.effects[0] instanceof UnknownEffectExpression &&
    unknownStmt instanceof ExprStmtNode &&
    unknownStmt.expr instanceof CallExpr &&
    unknownStmt.expr.func === "__reflow_unknown_effect" &&
    unknownStmt.expr.args[0]?.toString().includes("GOTO") === true,
);

{
  const fn = new IRFunction("opaque_barrier", 0x2000);
  const register = new IRRegister("r1", 64);
  const definition = new IRInstruction(
    0x2000,
    0x2002,
    IROpcode.Assign,
    [register],
    new AssignExpression(
      new RegisterExpression(register),
      new ConstantExpression(new IRConstant(42, 64)),
    ),
  );
  const barrier = new IRInstruction(
    0x2002,
    0x2004,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression("custom VM operation", ["CALL1"]),
  );
  fn.addInstruction(definition, 0x2000);
  fn.addInstruction(barrier, 0x2000);
  new DeadCodeElimPass().apply(fn);
  assert(
    "opaque effects keep register definitions they may observe",
    fn.entryBlock.instructions.includes(definition),
  );
}
