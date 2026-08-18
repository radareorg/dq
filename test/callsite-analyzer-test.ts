// test/callsite-analyzer-test.ts
// Focused tests for reaching-def-backed callsite argument recovery.

import {
  CallSiteAnalyzer,
  CallSiteSnapshot,
} from "../src/analysis/CallSiteAnalyzer.ts";
import {
  CallExpr,
  ConstExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ControlFlowSynthesizer } from "../src/structurer/ControlFlowSynthesizer.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

function stringConst(value: string): ConstantExpression {
  const constant = new IRConstant(0x100000, 64);
  constant.resolvedString = value;
  return new ConstantExpression(constant);
}

function numberConst(value: number): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, 64));
}

function assignReg(
  addr: number,
  reg: string,
  value: ConstantExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, 64)),
      value,
    ),
  );
}

function call(addr: number, target: string): IRInstruction {
  return new IRInstruction(addr, addr + 4, IROpcode.Call, [
    { toString: () => target },
  ]);
}

const arm64R2 = {
  getRegisterProfile: () => ({
    alias_info: [
      { role_str: "A0", reg: "x0" },
      { role_str: "A1", reg: "x1" },
      { role_str: "R0", reg: "x0" },
      { role_str: "SP", reg: "sp" },
      { role_str: "BP", reg: "fp" },
      { role_str: "PC", reg: "pc" },
    ],
    reg_info: [
      { name: "x0", size: 64, aliases: ["w0"] },
      { name: "w0", size: 32, parent: "x0" },
      { name: "x1", size: 64, aliases: ["w1"] },
      { name: "w1", size: 32, parent: "x1" },
      { name: "sp", size: 64 },
      { name: "fp", size: 64, aliases: ["x29"] },
      { name: "pc", size: 64 },
    ],
  }),
};

function analyzer(
  insts: IRInstruction[],
  snapshots?: Map<number, CallSiteSnapshot>,
) {
  const callArgRecovery = new CallArgRecovery(arm64R2 as any);
  const exprMapper = new ExprMapper({
    currentInsts: insts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  return new CallSiteAnalyzer({
    currentInsts: insts,
    localVarMap: new StackSlotNameMap(),
    exprMapper,
    callArgRecovery,
    cfSynthesizer: new ControlFlowSynthesizer(),
    argSnapshots: snapshots,
  });
}

const staleSnapshotCall = call(0x1004, "getenv");
const staleSnapshotInsts = [
  assignReg(0x1000, "x0", stringConst("COLUMNS")),
  staleSnapshotCall,
];
const staleSnapshotFacts = analyzer(
  staleSnapshotInsts,
  new Map([
    [staleSnapshotCall.addr, {
      regs: new Map([["x0", numberConst(1)]]),
      mem: new Map(),
    }],
  ]),
).analyze();
const staleSnapshotFact = staleSnapshotFacts.get(staleSnapshotCall.addr)!;

assert(
  "scan fallback beats stale numeric reaching-def arg",
  staleSnapshotFact.args[0] instanceof ConstExpr &&
    staleSnapshotFact.args[0].value === "COLUMNS",
);
assert(
  "stale snapshot records scan fallback provenance",
  staleSnapshotFact.provenance.includes("scan-fallback"),
);
assert(
  "stale snapshot fallback has medium confidence",
  staleSnapshotFact.confidence === "medium",
);

const strongSnapshotCall = call(0x2004, "getenv");
const strongSnapshotInsts = [
  assignReg(0x2000, "x0", numberConst(1)),
  strongSnapshotCall,
];
const strongSnapshotFacts = analyzer(
  strongSnapshotInsts,
  new Map([
    [strongSnapshotCall.addr, {
      regs: new Map([["x0", stringConst("COLUMNS")]]),
      mem: new Map(),
    }],
  ]),
).analyze();
const strongSnapshotFact = strongSnapshotFacts.get(strongSnapshotCall.addr)!;

assert(
  "concrete reaching-def arg beats weaker scan fallback",
  strongSnapshotFact.args[0] instanceof ConstExpr &&
    strongSnapshotFact.args[0].value === "COLUMNS",
);
assert(
  "strong snapshot records reaching-def provenance",
  strongSnapshotFact.provenance.includes("reaching-def-register"),
);
assert(
  "strong snapshot has high confidence",
  strongSnapshotFact.confidence === "high",
);

const chainedFirstCall = call(0x3004, "getenv");
const chainedSecondCall = call(0x3008, "puts");
const chainedFacts = analyzer([
  assignReg(0x3000, "x0", stringConst("TERM")),
  chainedFirstCall,
  chainedSecondCall,
]).analyze();
const chainedSecondFact = chainedFacts.get(chainedSecondCall.addr)!;
const chainedArg = chainedSecondFact.args[0] as CallExpr;
assert(
  "call-result argument keeps previous callee name",
  chainedArg instanceof CallExpr && chainedArg.func === "getenv",
);
assert(
  "call-result argument keeps previous recovered args",
  chainedArg.args[0] instanceof ConstExpr &&
    chainedArg.args[0].value === "TERM",
);

const i386R2 = {
  getRegisterProfile: () => ({
    alias_info: [
      { role_str: "A0", reg: "eax" },
      { role_str: "A1", reg: "ebx" },
      { role_str: "R0", reg: "eax" },
      { role_str: "SP", reg: "esp" },
      { role_str: "BP", reg: "ebp" },
      { role_str: "PC", reg: "eip" },
    ],
    reg_info: [
      { name: "eax", size: 32 },
      { name: "ebx", size: 32 },
      { name: "esp", size: 32 },
      { name: "ebp", size: 32 },
      { name: "eip", size: 32 },
    ],
  }),
  getNameAt: () => undefined,
  getStringAt: (addr: number) => addr === 0x8048668 ? { string: "%d" } : null,
};

const eax = new IRRegister("eax", 32);
const esp = new IRRegister("esp", 32);
const ebp = new IRRegister("ebp", 32);
const lea = (addr: number, offset: number): IRInstruction =>
  new IRInstruction(
    addr,
    addr + 3,
    IROpcode.Assign,
    [eax, new IRMemoryRef(ebp, offset, undefined, 1, 4)],
    new AssignExpression(
      new RegisterExpression(eax),
      new MemoryExpression(new IRMemoryRef(ebp, offset, undefined, 1, 4)),
    ),
    undefined,
    "lea",
  );
const stackStore = (addr: number, offset: number, value: any): IRInstruction =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [new IRMemoryRef(esp, offset, undefined, 1, 4)],
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(esp, offset, undefined, 1, 4)),
      value,
    ),
  );

const cdeclInsts = [
  lea(0x4000, -4),
  stackStore(0x4003, 8, new RegisterExpression(eax)),
  stackStore(
    0x4007,
    4,
    new ConstantExpression(new IRConstant(0x8048668, 32)),
  ),
  lea(0x400b, -13),
  stackStore(0x400e, 0, new RegisterExpression(eax)),
  call(0x4012, "sscanf"),
];
const cdeclLocals = new StackSlotNameMap();
cdeclLocals.setMemoryRef(new IRMemoryRef(ebp, -4, undefined, 1, 4), "value");
cdeclLocals.setMemoryRef(new IRMemoryRef(ebp, -13, undefined, 1, 1), "digit");
const cdeclRecovery = new CallArgRecovery(i386R2 as any);
const cdeclMapper = new ExprMapper({
  r2: i386R2 as any,
  currentInsts: cdeclInsts,
  localVarMap: cdeclLocals,
  getArgRegisters: () => cdeclRecovery.getArgRegisters(),
  arch: cdeclRecovery.archModel(),
});
const cdecl = cdeclRecovery.recoverStackStoreArgs(
  cdeclInsts,
  cdeclInsts.length - 1,
  (expr) => cdeclMapper.mapExpr(expr),
  (operand) => cdeclMapper.mapOperand(operand),
);
assert(
  "cdecl stack recovery keeps three contiguous args",
  cdecl.args.length === 3,
);
assert(
  "cdecl LEA arguments become address-of locals",
  cdecl.args[0] instanceof UnaryExpr &&
    cdecl.args[0].op === UnaryOperator.AddressOf &&
    cdecl.args[0].operand instanceof VarRefExpr &&
    cdecl.args[0].operand.name === "digit" &&
    cdecl.args[2] instanceof UnaryExpr &&
    cdecl.args[2].operand instanceof VarRefExpr &&
    cdecl.args[2].operand.name === "value",
);
assert(
  "cdecl short format string resolves by address",
  cdecl.args[1] instanceof ConstExpr && cdecl.args[1].value === "%d",
);
assert(
  "cdecl recovery records consumed outgoing stores",
  cdecl.consumedAddrs.length === 3,
);
