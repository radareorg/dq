// test/function-facts-test.ts
// Focused tests for radare2 variable metadata import.

import {
  buildFunctionFacts,
  buildLocalVarFacts,
  typeInfoFromR2,
} from "../src/analysis/FunctionFacts.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { LocalVarMapper } from "../src/structurer/LocalVarMapper.ts";
import { SwitchSynthesizer } from "../src/structurer/SwitchSynthesizer.ts";
import {
  AssignmentNode,
  AstKind,
  ConstExpr,
  ReturnNode,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const vars = [
  { name: "argc", kind: "reg", type: "signed int", ref: "x0" },
  { name: "argv", kind: "reg", type: "char **", ref: "x1" },
  {
    name: "var_0h",
    kind: "var",
    type: "int64_t",
    ref: { base: "sp", offset: 0 },
  },
  {
    name: "saved_arg",
    kind: "arg",
    type: "char *",
    ref: { base: "bp", offset: 8 },
  },
];

const facts = buildLocalVarFacts(vars);
assert("imports all afvj variables", facts.length === 4);

const argc = facts.find((fact) => fact.name === "argc");
assert("reg kind becomes argument fact", argc?.kind === "arg");
assert(
  "register argument storage is preserved",
  argc?.storage.kind === "register" && argc.storage.register === "x0",
);

const local = facts.find((fact) => fact.name === "var_0h");
assert("stack local storage is preserved", local?.storage.kind === "stack");
assert(
  "stack local uses canonical stack role",
  local?.storage.kind === "stack" && local.storage.baseRole === "stack",
);

const savedArg = facts.find((fact) => fact.name === "saved_arg");
assert(
  "frame arg storage is canonicalized",
  savedArg?.storage.kind === "stack" &&
    savedArg.storage.base === "rbp" &&
    savedArg.storage.baseRole === "frame",
);

const charPtrPtr = typeInfoFromR2("char **");
assert("pointer type is parsed", charPtrPtr?.isPointer === true);
assert(
  "nested pointer type is parsed",
  charPtrPtr?.underlyingType?.isPointer === true,
);

const fn = new IRFunction("f", 0x1000, TypeInfo.integer(32));
fn.localVarFacts = facts;
const localMap = new LocalVarMapper().buildLocalVarMap(fn);
assert(
  "local var mapper uses imported stack local",
  localMap.get("stack:sp:0") === "var_0h",
);
assert(
  "local var mapper uses imported stack argument",
  localMap.get("frame:rbp:8") === "saved_arg",
);

const switchFn = new IRFunction("switchy", 0x80, TypeInfo.integer(32));
const pred = switchFn.createBlock(0x80);
pred.addInstruction(
  new IRInstruction(
    0x80,
    0x84,
    IROpcode.Assign,
    [new IRRegister("w8", 32), new IRRegister("w0", 32)],
  ),
);
const switchBlock = switchFn.createBlock(0x100);
switchBlock.addInstruction(
  new IRInstruction(
    0x100,
    0x104,
    IROpcode.Cmp,
    [new IRRegister("w8", 32), new IRConstant(2, 32)],
  ),
);
switchBlock.switchOp = {
  addr: 0x100,
  minVal: 0,
  maxVal: 1,
  defaultAddr: 0x140,
  confidence: "high",
  provenance: ["r2-switch-op"],
  cases: [
    { addr: 0x100, value: 0, jump: 0x120 },
    { addr: 0x100, value: 1, jump: 0x130 },
  ],
};
const case0 = switchFn.createBlock(0x120);
case0.addInstruction(
  new IRInstruction(0x120, 0x124, IROpcode.Jmp, [
    new IRConstant(0x200, 64),
  ]),
);
const case1 = switchFn.createBlock(0x130);
case1.addInstruction(
  new IRInstruction(0x130, 0x134, IROpcode.Jmp, [
    new IRConstant(0x200, 64),
  ]),
);
const def = switchFn.createBlock(0x140);
def.addInstruction(new IRInstruction(0x140, 0x144, IROpcode.Nop));
const join = switchFn.createBlock(0x200);
join.addInstruction(new IRInstruction(0x200, 0x204, IROpcode.Ret));
switchFn.addEdge(0x80, 0x100);
switchFn.addEdge(0x120, 0x200);
switchFn.addEdge(0x130, 0x200);
switchFn.addEdge(0x140, 0x200);

const switchFacts = buildFunctionFacts(switchFn).switches;
assert("builds one switch fact", switchFacts.length === 1);
assert(
  "switch fact keeps recovered provenance",
  switchFacts[0].provenance.includes("r2-switch-op"),
);
assert(
  "switch fact resolves common join before AST synthesis",
  switchFacts[0].joinBlock?.addr === 0x200,
);
assert(
  "switch fact resolves default block before AST synthesis",
  switchFacts[0].defaultBlock?.addr === 0x140,
);
assert(
  "switch fact carries expression evidence from reaching register definition",
  switchFacts[0].expression.operand instanceof IRRegister &&
    switchFacts[0].expression.operand.name === "w0",
);

const terminalSwitchFn = new IRFunction(
  "terminal_switch",
  0x300,
  TypeInfo.integer(32),
);
const terminalDispatch = terminalSwitchFn.createBlock(0x300);
const switchInst = new IRInstruction(
  0x304,
  0x308,
  IROpcode.Invalid,
  [new IRRegister("r1", 64)],
  undefined,
  undefined,
  "switch_imm",
);
(switchInst as any).opType = "switch";
terminalDispatch.addInstruction(switchInst);
terminalDispatch.switchOp = {
  addr: 0x304,
  minVal: 0,
  maxVal: 2,
  defaultAddr: 0x340,
  confidence: "high",
  provenance: ["r2-switch-op"],
  cases: [
    { addr: 0x400, value: 0, jump: 0x320 },
    { addr: 0x404, value: 1, jump: 0x330 },
    { addr: 0x408, value: 2, jump: 0x320 },
  ],
};
for (const addr of [0x320, 0x330, 0x340]) {
  const block = terminalSwitchFn.createBlock(addr);
  block.addInstruction(
    new IRInstruction(addr, addr + 4, IROpcode.Ret),
  );
  terminalSwitchFn.addEdge(0x300, addr);
}
const terminalSwitchFacts = buildFunctionFacts(terminalSwitchFn).switches;
assert(
  "all-return switch does not require a common join",
  terminalSwitchFacts.length === 1 &&
    terminalSwitchFacts[0].joinBlock === undefined,
);
assert(
  "r2 switch operand identifies the selector register",
  terminalSwitchFacts[0].expression.register === "r1" &&
    terminalSwitchFacts[0].expression.provenance.includes(
      "r2-switch-selector",
    ),
);
assert(
  "switch dispatch setup stays outside the consumed case region",
  !terminalSwitchFacts[0].regionTargets.has(0x300),
);

const dispatchSetup = new AssignmentNode(
  [0x300, 0x304],
  new VarRefExpr([0x300, 0x304], "r1"),
  new VarRefExpr([0x300, 0x304], "tag"),
);
const terminalStatements = [
  dispatchSetup,
  new ReturnNode([0x320, 0x324], new ConstExpr([0x320, 0x324], 10)),
  new ReturnNode([0x330, 0x334], new ConstExpr([0x330, 0x334], 20)),
  new ReturnNode([0x340, 0x344], new ConstExpr([0x340, 0x344], 30)),
];
const synthesized = new SwitchSynthesizer().synthesizeSwitches(
  terminalStatements,
  terminalSwitchFacts,
  { mapOperandFn: () => undefined },
);
const terminalSwitch = terminalStatements[1] as SwitchNode;
assert(
  "switch synthesis preserves dispatch-block setup statements",
  synthesized && terminalStatements.length === 2 &&
    terminalStatements[0] === dispatchSetup &&
    terminalSwitch.kind === AstKind.Switch,
);
assert(
  "switch synthesis stacks labels that share one target body",
  terminalSwitch.cases[0].label === 0 &&
    terminalSwitch.cases[0].body.statements.length === 0 &&
    terminalSwitch.cases[1].label === 2 &&
    terminalSwitch.cases[1].body.statements[0]?.kind === AstKind.Return,
);

switchBlock.switchOp.confidence = "low";
const lowSwitchDiagnostics = buildFunctionFacts(switchFn).diagnostics;
assert(
  "low confidence switch is diagnosed instead of emitted as fact",
  lowSwitchDiagnostics.some((diag) =>
    diag.phase === "switch-facts" &&
    diag.addr === 0x100 &&
    diag.message.includes("confidence low")
  ),
);
