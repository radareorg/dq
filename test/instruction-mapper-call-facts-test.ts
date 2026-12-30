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
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  SystemEffectExpression,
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

for (const ret of ["void", "int"]) {
  const node = new InstructionMapper({
    r2: { getFunctionType: () => ({ ret, args: [] }) } as any,
    currentInsts,
    exprMapper,
    callArgRecovery,
    callSiteFacts: new Map([[call.addr, {
      addr: call.addr,
      target: "tick",
      args: [],
      confidence: "high",
      provenance: ["signature"],
      returnStorage: "x2",
    }]]),
  }).mapInstruction(call) as ExprStmtNode;
  const result = node.expr as CallExpr;
  assert(
    `explicit result slot respects the ${ret} prototype`,
    ret === "void"
      ? result.returnStorage === undefined
      : result.returnStorage === "x2",
  );
}

for (const isGo of [false, true]) {
  const panic = new IRInstruction(0x1010, 0x1014, IROpcode.Call, []);
  const node = new InstructionMapper({
    r2: {
      getGoFunctionAt: (addr: number) =>
        isGo ? { addr, name: "runtime.panicBounds" } : undefined,
      getFunctionType: () => ({ ret: "int64_t", args: [] }),
    } as any,
    currentInsts: [panic],
    exprMapper,
    callArgRecovery,
    callSiteFacts: new Map([[panic.addr, {
      addr: panic.addr,
      target: "runtime.panicBounds",
      targetAddr: 0x9000,
      args: [],
      confidence: "high",
      provenance: ["signature"],
    }]]),
  }).mapInstruction(panic) as ExprStmtNode;
  const expr = node.expr as CallExpr;
  assert(
    `panic termination requires Go target metadata (${isGo})`,
    isGo
      ? expr.doesNotReturn === true && expr.typeInfo?.name === "void"
      : !expr.doesNotReturn,
  );
}

{
  const tail = new IRInstruction(
    0x8000,
    0x8004,
    IROpcode.Jmp,
    [new IRConstant(0x9000, 64)],
    new AssignExpression(
      new RegisterExpression(new IRRegister("pc", 64)),
      new ConstantExpression(new IRConstant(0x9000, 64)),
    ),
  );
  tail.callTarget = "dbg.std::io::stdio::_print";
  const node = new InstructionMapper({
    currentInsts: [tail],
    exprMapper,
    callArgRecovery,
    callSiteFacts: new Map([[tail.addr, {
      addr: tail.addr,
      target: "dbg.std::io::stdio::_print",
      args: [],
      confidence: "high",
      provenance: ["signature"],
    }]]),
  }).mapInstruction(tail);
  assert(
    "DWARF-named tail calls remain calls rather than external gotos",
    node instanceof ReturnNode && node.expr instanceof CallExpr &&
      node.expr.targetAddr === 0x9000,
  );
}

for (const verified of [false, true]) {
  const transfer = new IRInstruction(
    0x8000,
    0x8004,
    IROpcode.Jmp,
    [],
    new SystemEffectExpression("control", "indirect-jump", "all", [
      new ConstantExpression(new IRConstant(0x9000, 64)),
    ]),
  );
  transfer.callTarget = "sym.target";
  transfer.tailCall = verified;
  transfer.forwardsEntryArguments = verified;
  const node = new InstructionMapper({
    currentInsts: [transfer],
    exprMapper,
    callArgRecovery,
    callSiteFacts: new Map([[transfer.addr, {
      addr: transfer.addr,
      target: transfer.callTarget,
      targetAddr: 0x9000,
      args: [new VarRefExpr([transfer.addr, transfer.endAddr], "value")],
      confidence: "high",
      provenance: ["signature"],
    }]]),
  }).mapInstruction(transfer);
  assert(
    `only verified forwarding lifts a constant indirect jump (${verified})`,
    verified
      ? node instanceof ReturnNode && node.expr instanceof CallExpr &&
        node.expr.targetAddr === 0x9000 &&
        node.expr.args[0].toString() === "value"
      : node instanceof ExprStmtNode &&
        node.expr.toString().startsWith("__reflow_control_indirect_jump("),
  );
}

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
  withFactCall.typeInfo?.name === "char *" &&
    withFactCall.typeInfo.isPointer === true,
);
assert(
  "instruction mapper annotates call argument type from function facts",
  withFactCall.args[0].typeInfo?.name === "char *" &&
    withFactCall.args[0].typeInfo.isPointer === true,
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

{
  const log = new IRInstruction(0x1014, 0x1018, IROpcode.Call, [
    { toString: () => "report" } as any,
  ]);
  const mapper = new InstructionMapper({
    r2: {
      getFunctionType: () => ({
        ret: "void",
        args: [{ type: "char *" }, { type: "..." }],
      }),
    } as any,
    currentInsts: [log],
    exprMapper,
    callArgRecovery,
    callSiteFacts: new Map([[log.addr, {
      addr: log.addr,
      target: "report",
      args: [
        new ConstExpr([0, 0], "%d %d"),
        new ConstExpr([0, 0], 5),
        new ConstExpr([0, 0], 6),
      ],
      confidence: "high",
      provenance: ["reaching-def-register"],
    }]]),
  });
  const stmt = mapper.mapInstruction(log) as ExprStmtNode;
  const args = (stmt.expr as CallExpr).args;
  assert(
    "ellipsis neither types nor truncates recovered arguments",
    args.length === 3 && args[0].typeInfo?.isPointer === true &&
      args[1].typeInfo?.name !== "...",
  );
}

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

// Call prototypes select the result bank independently of the function being
// decompiled. On AArch64 JNI and ordinary C floating returns use F0.
{
  const profile = {
    alias_info: [
      { role_str: "A0", reg: "x0" },
      { role_str: "R0", reg: "x0" },
      { role_str: "F0", reg: "d0" },
    ],
    reg_info: [
      { type_str: "gpr", name: "x0", size: 64, offset: 0 },
      { type_str: "gpr", name: "w0", size: 32, offset: 0 },
      { type_str: "fpu", name: "s0", size: 32, offset: 0 },
      { type_str: "fpu", name: "d0", size: 64, offset: 0 },
    ],
  };
  const r2 = {
    getRegisterProfile: () => profile,
    getFunctionType: (name: string) =>
      name === "read_temperature" ? { name, ret: "float", args: [] } : null,
  } as any;
  const recovery = new CallArgRecovery(r2);
  const floatCall = new IRInstruction(0x1030, 0x1034, IROpcode.Call, []);
  const doubleCall = new IRInstruction(0x1034, 0x1038, IROpcode.Call, []);
  const cFloatCall = new IRInstruction(0x1038, 0x103c, IROpcode.Call, []);
  const integerCall = new IRInstruction(0x103c, 0x1040, IROpcode.Call, []);
  const insts = [floatCall, doubleCall, cFloatCall, integerCall];
  const mapper = new InstructionMapper({
    r2,
    currentInsts: insts,
    exprMapper: new ExprMapper({
      r2,
      currentInsts: insts,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => recovery.getArgRegisters(),
      arch: recovery.archModel(),
    }),
    callArgRecovery: recovery,
    // The enclosing native method itself returns jfloat in s0. This must not
    // change the result bank selected for calls made by that method.
    currentFunctionReturnStorage: "s0",
    callSiteFacts: new Map([
      [
        floatCall.addr,
        {
          addr: floatCall.addr,
          target: "JNIEnv.CallFloatMethod",
          args: [
            new VarRefExpr([0, 0], "env"),
            new VarRefExpr([0, 0], "object"),
            new VarRefExpr([0, 0], "method"),
          ],
          confidence: "high",
          provenance: ["register-defs"],
        },
      ],
      [
        doubleCall.addr,
        {
          addr: doubleCall.addr,
          target: "JNIEnv.CallDoubleMethod",
          args: [
            new VarRefExpr([0, 0], "env"),
            new VarRefExpr([0, 0], "object"),
            new VarRefExpr([0, 0], "method"),
          ],
          confidence: "high",
          provenance: ["register-defs"],
        },
      ],
      [
        cFloatCall.addr,
        {
          addr: cFloatCall.addr,
          target: "read_temperature",
          args: [],
          confidence: "high",
          provenance: ["register-defs"],
        },
      ],
      [
        integerCall.addr,
        {
          addr: integerCall.addr,
          target: "JNIEnv.GetVersion",
          args: [new VarRefExpr([0, 0], "env")],
          confidence: "high",
          provenance: ["register-defs"],
        },
      ],
    ] as any),
  });
  const mappedFloat = (mapper.mapInstruction(floatCall) as ExprStmtNode)
    .expr as CallExpr;
  const mappedDouble = (mapper.mapInstruction(doubleCall) as ExprStmtNode)
    .expr as CallExpr;
  const mappedCFloat = (mapper.mapInstruction(cFloatCall) as ExprStmtNode)
    .expr as CallExpr;
  const mappedInteger = (mapper.mapInstruction(integerCall) as ExprStmtNode)
    .expr as CallExpr;
  assert(
    "JNI jfloat calls carry s0 result storage",
    mappedFloat.typeInfo?.name === "jfloat" &&
      mappedFloat.returnStorage === "s0",
  );
  assert(
    "JNI jdouble calls carry d0 result storage",
    mappedDouble.typeInfo?.name === "jdouble" &&
      mappedDouble.returnStorage === "d0",
  );
  assert(
    "ordinary float prototypes use the same architecture selector",
    mappedCFloat.typeInfo?.name === "float" &&
      mappedCFloat.returnStorage === "s0",
  );
  assert(
    "integer JNI calls keep x0 inside an s0-returning native method",
    mappedInteger.typeInfo?.name === "jint" &&
      mappedInteger.returnStorage === "x0",
  );
}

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

for (const name of ["x8", "destination"]) {
  const target = new IRRegister(name, 64);
  const jump = new IRInstruction(
    0x1008,
    0x100c,
    IROpcode.Jmp,
    [target],
    new AssignExpression(
      new RegisterExpression(new IRRegister("pc", 64)),
      new RegisterExpression(target),
    ),
  );
  const mapped = mapperWithoutFacts.mapInstruction(jump);
  assert(
    `a typed register jump preserves its destination (${name})`,
    mapped instanceof ExprStmtNode &&
      mapped.expr.toString() === `__reflow_control_indirect_jump(${name})`,
  );
}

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
cbnzPc.condCode = "cbnz";
cbnzPc.jump = 0x1300;
cbnzPc.fail = 0x1010;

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

const isattyCall = new IRInstruction(0x2000, 0x2004, IROpcode.Call);
isattyCall.callTarget = "isatty";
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
isattyBranch.condCode = "cbnz";
isattyBranch.jump = 0x2100;
isattyBranch.fail = 0x2008;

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
      returnStorage: "w0",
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

function conditionWithPrefix(
  prefix: IRInstruction[],
  blocks?: Map<number, number>,
): string {
  const branch = new IRInstruction(
    0x3000,
    0x3004,
    IROpcode.CJmp,
    [
      new IRRegister("w0", 32),
      new IRConstant(0x3100, 64),
    ],
    new AssignExpression(
      new RegisterExpression(new IRRegister("pc", 64)),
      new ConstantExpression(new IRConstant(0x3100, 64)),
    ),
  );
  Object.assign(branch, { condCode: "cbnz", jump: 0x3100, fail: 0x3004 });
  const insts = [...prefix, branch];
  const expr = new ExprMapper({
    currentInsts: insts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  const mapper = new InstructionMapper({
    currentInsts: insts,
    instructionBlocks: blocks,
    exprMapper: expr,
    callArgRecovery,
    callSiteFacts: new Map([[isattyCall.addr, {
      addr: isattyCall.addr,
      target: "isatty",
      returnStorage: "w0",
      args: [new ConstExpr([0, 0], 1)],
      confidence: "high",
      provenance: ["signature"],
    }]]),
  });
  return (mapper.mapInstruction(branch) as IfNode).condition.toString();
}
const guardedCall = Object.assign(Object.create(isattyCall), {
  conditionalCall: new RegisterExpression(new IRRegister("w2", 32)),
});
assert(
  "a guarded producer cannot become an unconditional condition call",
  conditionWithPrefix([guardedCall]) === "(w0 != 0)",
);
const unrelatedJump = new IRInstruction(0x2004, 0x2008, IROpcode.Jmp, [
  new IRConstant(0x2500, 64),
]);
assert(
  "condition call-result recovery stops at unstructured control flow",
  conditionWithPrefix([isattyCall, unrelatedJump]) === "(w0 != 0)",
);
assert(
  "a neighboring basic block's call is not a branch operand",
  conditionWithPrefix(
    [isattyCall],
    new Map([[isattyCall.addr, 0x2000], [0x3000, 0x3000]]),
  ) === "(w0 != 0)",
);
assert(
  "call-result recovery still works within a proved basic block",
  conditionWithPrefix(
    [isattyCall],
    new Map([[isattyCall.addr, 0x2000], [0x3000, 0x2000]]),
  ) === "(isatty(1) != 0)",
);

const hiddenWrite = new IRInstruction(
  0x2004,
  0x2008,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new RegisterExpression(new IRRegister("x9", 64)),
    new ConstantExpression(new IRConstant(7, 64)),
  ),
);
hiddenWrite.exprs = [
  new AssignExpression(
    new RegisterExpression(new IRRegister("w0", 32)),
    new ConstantExpression(new IRConstant(0, 32)),
  ),
  hiddenWrite.expr!,
];
assert(
  "secondary instruction effects kill a stale condition call result",
  conditionWithPrefix([isattyCall, hiddenWrite]) === "(w0 != 0)",
);
