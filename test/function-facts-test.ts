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
  switchFacts[0].joinBlock.addr === 0x200,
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
