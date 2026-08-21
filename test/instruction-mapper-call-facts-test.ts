// test/instruction-mapper-call-facts-test.ts
// Calls are rendered from callsite facts; InstructionMapper does not recover
// arguments by scanning previous instructions.

import {
  AstKind,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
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
  r2: {
    getFunctionType: (name: string) =>
      name === "getenv"
        ? {
          name: "getenv",
          ret: "char *",
          args: [{ type: "const char *", name: "name" }],
        }
        : null,
  } as any,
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
assert(
  "instruction mapper annotates call return type from function facts",
  withFactCall.typeInfo?.name === "char *" && withFactCall.typeInfo?.isPointer,
);
assert(
  "instruction mapper annotates call argument type from function facts",
  withFactCall.args[0].typeInfo?.name === "char *" &&
    withFactCall.args[0].typeInfo?.isPointer,
);

// Over-recovered trailing args are dropped using the tfj prototype arity,
// not a hardcoded per-function table.
const overCall = new IRInstruction(0x1010, 0x1014, IROpcode.Call, [
  { toString: () => "getenv" } as any,
]);
const overMapper = new InstructionMapper({
  r2: {
    getFunctionType: (name: string) =>
      name === "getenv"
        ? {
          name: "getenv",
          ret: "char *",
          args: [{ type: "const char *", name: "name" }],
        }
        : null,
  } as any,
  currentInsts: [overCall],
  exprMapper,
  callArgRecovery,
  callSiteFacts: new Map([[
    overCall.addr,
    {
      addr: overCall.addr,
      target: "getenv",
      args: [
        new ConstExpr([0, 0], "COLUMNS"),
        new ConstExpr([0, 0], "stale"),
      ],
      confidence: "high",
      provenance: ["reaching-def-register"],
    },
  ]]),
});
const overStmt = overMapper.mapInstruction(overCall) as ExprStmtNode;
const overCallExpr = overStmt.expr as CallExpr;
assert(
  "prototype arity truncates over-recovered call args",
  overCallExpr.args.length === 1 &&
    (overCallExpr.args[0] as ConstExpr).value === "COLUMNS",
);

const cfCompareCall = new IRInstruction(0x1020, 0x1024, IROpcode.Call, [
  { toString: () => "sym.imp.CFStringCompare" } as any,
]);
const cfCompareMapper = new InstructionMapper({
  r2: {
    // This is the empty import stub radare2 reports for the native fixture.
    getFunctionType: () => ({ ret: "void", args: [] }),
  } as any,
  currentInsts: [cfCompareCall],
  exprMapper,
  callArgRecovery,
  callSiteFacts: new Map([[
    cfCompareCall.addr,
    {
      addr: cfCompareCall.addr,
      target: "sym.imp.CFStringCompare",
      args: [
        new ConstExpr([0, 0], 1),
        new ConstExpr([0, 0], 2),
        new ConstExpr([0, 0], 0),
      ],
      confidence: "high",
      provenance: ["reaching-def-register"],
    },
  ]]),
});
const cfCompareStmt = cfCompareMapper.mapInstruction(
  cfCompareCall,
) as ExprStmtNode;
const cfCompareExpr = cfCompareStmt.expr as CallExpr;
assert(
  "CoreFoundation catalog overrides empty import prototypes",
  cfCompareExpr.args.length === 3,
);
assert(
  "CFComparisonResult uses its CFIndex-sized return type",
  cfCompareExpr.typeInfo?.name === "CFComparisonResult" &&
    cfCompareExpr.typeInfo?.size === 64,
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

const cbnzPc = new IRInstruction(
  0x100c,
  0x1010,
  IROpcode.CJmp,
  [new IRRegister("w0", 32), new IRConstant(0x1300, 64)],
  new AssignExpression(
    new RegisterExpression(new IRRegister("pc", 64)),
    new ConstantExpression(new IRConstant(0x1300, 64)),
  ),
);
(cbnzPc as any).condCode = "cbnz";
(cbnzPc as any).jump = 0x1300;
(cbnzPc as any).fail = 0x1010;

const cbnzExprMapper = new ExprMapper({
  currentInsts: [cbnzPc],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => callArgRecovery.getArgRegisters(),
});
const cbnzMapper = new InstructionMapper({
  currentInsts: [cbnzPc],
  exprMapper: cbnzExprMapper,
  callArgRecovery,
});
const mappedCbnz = cbnzMapper.mapInstruction(cbnzPc) as IfNode;
assert(
  "cbnz program-counter write maps to conditional goto",
  mappedCbnz.kind === AstKind.If &&
    mappedCbnz.condition.toString() === "(w0 != 0)",
);

const isattyCall = new IRInstruction(0x2000, 0x2004, IROpcode.Call, [
  { toString: () => "isatty" } as any,
]);
const isattyBranch = new IRInstruction(
  0x2004,
  0x2008,
  IROpcode.CJmp,
  [new IRRegister("w0", 32), new IRConstant(0x2100, 64)],
  new AssignExpression(
    new RegisterExpression(new IRRegister("pc", 64)),
    new ConstantExpression(new IRConstant(0x2100, 64)),
  ),
);
(isattyBranch as any).condCode = "cbnz";
(isattyBranch as any).jump = 0x2100;
(isattyBranch as any).fail = 0x2008;

const isattyExprMapper = new ExprMapper({
  currentInsts: [isattyCall, isattyBranch],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => callArgRecovery.getArgRegisters(),
});
const isattyMapper = new InstructionMapper({
  currentInsts: [isattyCall, isattyBranch],
  exprMapper: isattyExprMapper,
  callArgRecovery,
  callSiteFacts: new Map([[
    isattyCall.addr,
    {
      addr: isattyCall.addr,
      target: "isatty",
      args: [new ConstExpr([0, 0], 1)],
      confidence: "high",
      provenance: ["reaching-def-register"],
    },
  ]]),
});
const mappedIsattyBranch = isattyMapper.mapInstruction(isattyBranch) as IfNode;
assert(
  "cbnz over a call return register uses the call result",
  mappedIsattyBranch.kind === AstKind.If &&
    mappedIsattyBranch.condition.toString() === "(isatty(1) != 0)",
);
