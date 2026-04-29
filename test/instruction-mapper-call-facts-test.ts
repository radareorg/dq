// test/instruction-mapper-call-facts-test.ts
// Calls are rendered from callsite facts; InstructionMapper does not recover
// arguments by scanning previous instructions.

import {
  AstKind,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const assignArg = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new RegisterExpression(new IRRegister("x0", 64)),
    new ConstantExpression(new IRConstant(1, 64)),
  ),
);
const call = new IRInstruction(0x1004, 0x1008, IROpcode.Call, [
  { toString: () => "getenv" } as any,
]);
const currentInsts = [assignArg, call];
const callArgRecovery = new CallArgRecovery();
const exprMapper = new ExprMapper({
  currentInsts,
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => callArgRecovery.getArgRegisters(),
});

const mapperWithoutFacts = new InstructionMapper({
  currentInsts,
  exprMapper,
  callArgRecovery,
});
const withoutFact = mapperWithoutFacts.mapInstruction(call) as ExprStmtNode;
const withoutFactCall = withoutFact.expr as CallExpr;
assert(
  "instruction mapper does not scan call args without facts",
  withoutFactCall.args.length === 0,
);

const mapperWithFacts = new InstructionMapper({
  currentInsts,
  exprMapper,
  callArgRecovery,
  callSiteFacts: new Map([[
    call.addr,
    {
      addr: call.addr,
      target: "getenv",
      args: [new ConstExpr([0, 0], "COLUMNS")],
      confidence: "high",
      provenance: ["reaching-def-register"],
    },
  ]]),
});
const withFact = mapperWithFacts.mapInstruction(call) as ExprStmtNode;
const withFactCall = withFact.expr as CallExpr;
assert(
  "instruction mapper renders call args from facts",
  withFactCall.args[0] instanceof ConstExpr &&
    withFactCall.args[0].value === "COLUMNS",
);

const pcJump = new IRInstruction(
  0x1008,
  0x100c,
  IROpcode.Jmp,
  [],
  new AssignExpression(
    new RegisterExpression(new IRRegister("pc", 64)),
    new ConstantExpression(new IRConstant(0x1200, 64)),
  ),
);
const mappedJump = mapperWithoutFacts.mapInstruction(pcJump) as GotoNode;
assert(
  "constant program-counter write maps to goto",
  mappedJump.kind === AstKind.Goto &&
    mappedJump.target === 0x1200 &&
    mappedJump.label === "label_1200",
);
