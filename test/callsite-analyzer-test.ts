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
      { role_str: "A2", reg: "x2" },
      { role_str: "A3", reg: "x3" },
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
      { name: "x2", size: 64, aliases: ["w2"] },
      { name: "w2", size: 32, parent: "x2" },
      { name: "x3", size: 64, aliases: ["w3"] },
      { name: "w3", size: 32, parent: "x3" },
      { name: "x8", size: 64, aliases: ["w8"] },
      { name: "w8", size: 32, parent: "x8" },
      { name: "x9", size: 64, aliases: ["w9"] },
      { name: "w9", size: 32, parent: "x9" },
      { name: "sp", size: 64 },
      { name: "fp", size: 64, aliases: ["x29"] },
      { name: "pc", size: 64 },
    ],
  }),
};

function analyzer(
  insts: IRInstruction[],
  snapshots?: Map<number, CallSiteSnapshot>,
  r2: any = arm64R2,
) {
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: insts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  return new CallSiteAnalyzer({
    r2,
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

// Message arguments may be assigned before receiver/selector. The ordinary
// two-leading-argument scan would stop before seeing x2/x3; selector arity
// requests the rest without crossing an earlier call.
const objcCall = call(0x3030, "sym.imp.objc_msgSend");
const objcFacts = analyzer([
  assignReg(0x3010, "x3", stringConst("key")),
  assignReg(0x3014, "x2", stringConst("value")),
  assignReg(0x3018, "x0", stringConst("dictionary")),
  assignReg(0x301c, "x1", stringConst("setObject:forKey:")),
  objcCall,
]).analyze();
const objcArgs = objcFacts.get(objcCall.addr)!.args;
assert(
  "objc selector arity recovers message arguments",
  objcArgs.length === 4 &&
    objcArgs[2] instanceof ConstExpr && objcArgs[2].value === "value" &&
    objcArgs[3] instanceof ConstExpr && objcArgs[3].value === "key",
);

const objcStubCall = call(0x3060, "sym._objc_msgSend_combine:with:");
const objcStubFacts = analyzer([
  assignReg(0x3040, "x3", stringConst("right")),
  assignReg(0x3044, "x2", stringConst("left")),
  assignReg(0x3048, "x0", stringConst("target")),
  objcStubCall,
]).analyze();
const objcStubArgs = objcStubFacts.get(objcStubCall.addr)!.args;
assert(
  "selector-specialized stub skips the selector register",
  objcStubArgs.length === 3 &&
    objcStubArgs[0] instanceof ConstExpr &&
    objcStubArgs[0].value === "target" &&
    objcStubArgs[1] instanceof ConstExpr && objcStubArgs[1].value === "left" &&
    objcStubArgs[2] instanceof ConstExpr && objcStubArgs[2].value === "right",
);

const reg = (name: string) => new IRRegister(name, 64);
const assignExpr = (
  addr: number,
  dst: RegisterExpression | MemoryExpression,
  src: RegisterExpression | MemoryExpression | ConstantExpression,
) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
const indirectObjCR2 = {
  ...arm64R2,
  getNameAt: (addr: number) =>
    addr === 0x4008 ? "reloc.objc_msgSend" : undefined,
  getObjCSelectorAt: (addr: number) =>
    addr === 0x8098 ? "combine:with:" : undefined,
};
const indirectObjCCall = call(0x30a8, "x8");
const indirectObjCFacts = analyzer(
  [
    assignReg(0x3064, "x8", numberConst(0x4000)),
    assignExpr(
      0x3068,
      new RegisterExpression(reg("x8")),
      new MemoryExpression(new IRMemoryRef(reg("x8"), 8)),
    ),
    assignExpr(
      0x306c,
      new MemoryExpression(new IRMemoryRef(reg("sp"))),
      new RegisterExpression(reg("x8")),
    ),
    assignExpr(
      0x3070,
      new RegisterExpression(reg("x8")),
      new MemoryExpression(new IRMemoryRef(reg("sp"))),
    ),
    assignReg(0x3074, "x0", stringConst("target")),
    assignReg(0x3078, "x9", numberConst(0x8000)),
    assignExpr(
      0x307c,
      new RegisterExpression(reg("x1")),
      new MemoryExpression(new IRMemoryRef(reg("x9"), 0x98)),
    ),
    assignReg(0x3080, "x2", stringConst("left")),
    assignReg(0x3084, "x3", stringConst("right")),
    indirectObjCCall,
  ],
  undefined,
  indirectObjCR2,
).analyze();
const indirectObjCFact = indirectObjCFacts.get(indirectObjCCall.addr)!;
assert(
  "indirect runtime GOT call resolves to objc_msgSend",
  indirectObjCFact.target === "reloc.objc_msgSend",
);
assert(
  "selector reference participates in classic message recovery",
  indirectObjCFact.args[1] instanceof ConstExpr &&
    indirectObjCFact.args[1].value === "combine:with:",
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
