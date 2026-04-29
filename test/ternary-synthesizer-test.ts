// test/ternary-synthesizer-test.ts
// Focused tests for fact-backed ternary synthesis.

import { TernarySynthesizer } from "../src/structurer/TernarySynthesizer.ts";
import {
  ArrayAccessExpr,
  BinaryExpr,
  ConstExpr,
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
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string, size = 64): IRRegister {
  return new IRRegister(name, size);
}

function regExpr(name: string): RegisterExpression {
  return new RegisterExpression(reg(name));
}

function stringConst(value: string): ConstantExpression {
  const constant = new IRConstant(0x100000, 64);
  constant.resolvedString = value;
  return new ConstantExpression(constant);
}

function numConst(value: number): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, 64));
}

function assign(
  addr: number,
  dst: any,
  src: any,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
}

function jump(addr: number, target: number): IRInstruction {
  const inst = new IRInstruction(addr, addr + 4, IROpcode.Jmp, [
    new IRConstant(target, 64),
  ]);
  (inst as any).jump = target;
  return inst;
}

const argvLoad = new MemoryExpression(new IRMemoryRef(reg("x1"), 8));
const cmp = new IRInstruction(0x1008, 0x100c, IROpcode.Cmp, [
  reg("x0"),
  new IRConstant(1, 64),
]);
const csel = new IRInstruction(0x100c, 0x1010, IROpcode.Cmov, [
  reg("x10"),
  reg("x9"),
  reg("x8"),
]);
(csel as any).condCode = "gt";

const synthesizer = new TernarySynthesizer();
const context = {
  mapExprFn: (expr: any): any => {
    if (expr instanceof ConstantExpression) {
      return new ConstExpr(
        [0, 0],
        expr.constant.resolvedString ?? expr.constant.value,
      );
    }
    if (expr instanceof MemoryExpression) {
      return new ArrayAccessExpr(
        [0, 0],
        new VarRefExpr([0, 0], "argv"),
        new ConstExpr([0, 0], 1),
      );
    }
    if (expr instanceof RegisterExpression) {
      return new VarRefExpr([0, 0], expr.register.name);
    }
    return expr;
  },
  mapOperandFn: (op: any): any => {
    if (op instanceof IRRegister && op.name === "x0") {
      return new VarRefExpr([0, 0], "argc");
    }
    if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
    return new VarRefExpr([0, 0], String(op.name || op));
  },
  getArgumentIndex: (name: string): number =>
    name === "x0" ? 0 : name === "x1" ? 1 : -1,
  getArgumentName: (index: number): string | undefined =>
    index === 0 ? "argc" : index === 1 ? "argv" : undefined,
};

const conditionalStore = [
  assign(0x1000, regExpr("x9"), argvLoad),
  assign(0x1004, regExpr("x8"), stringConst("World")),
  cmp,
  csel,
  assign(
    0x1010,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x10"),
  ),
];
const decls = synthesizer.synthesizeFromSlots(
  conditionalStore,
  new StackSlotNameMap(),
  context,
);

assert("conditional move creates one ternary declaration", decls.length === 1);
const init = decls[0].initializer as any;
assert(
  "ternary condition uses recovered compare",
  init.condition instanceof BinaryExpr,
);
assert(
  "ternary condition compares argc > 1",
  init.condition.toString() === "(argc > 1)",
);
assert(
  "ternary true value uses recovered argv access",
  init.whenTrue.toString() === "argv[1]",
);
assert(
  "ternary false value uses recovered constant",
  init.whenFalse.toString() === '"World"',
);

const branchCmp = new IRInstruction(0x3000, 0x3004, IROpcode.Cmp, [
  reg("x0"),
  new IRConstant(2, 64),
]);
const branch = new IRInstruction(0x3004, 0x3008, IROpcode.CJmp, [
  new IRConstant(0x3010, 64),
]);
(branch as any).condCode = "lt";
(branch as any).jump = 0x3010;
(branch as any).fail = 0x3008;

const diamondStore = [
  branchCmp,
  branch,
  assign(0x3008, regExpr("x8"), argvLoad),
  jump(0x300c, 0x3018),
  assign(0x3010, regExpr("x8"), stringConst("World")),
  assign(
    0x3018,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x8"),
  ),
];
const diamondDecls = synthesizer.synthesizeFromSlots(
  diamondStore,
  new StackSlotNameMap(),
  context,
);

assert(
  "branch diamond creates one ternary declaration",
  diamondDecls.length === 1,
);
const diamondInit = diamondDecls[0].initializer as any;
assert(
  "branch diamond inverts taken condition for fallthrough value",
  diamondInit.condition.toString() === "(argc > 1)",
);
assert(
  "branch diamond true value uses fallthrough argv access",
  diamondInit.whenTrue.toString() === "argv[1]",
);
assert(
  "branch diamond false value uses taken default",
  diamondInit.whenFalse.toString() === '"World"',
);

const constAndLoadWithoutCondition = [
  assign(
    0x2000,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    stringConst("World"),
  ),
  assign(
    0x2004,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    argvLoad,
  ),
];
const noDecls = synthesizer.synthesizeFromSlots(
  constAndLoadWithoutCondition,
  new StackSlotNameMap(),
  context,
);

assert(
  "slot const plus load without cmov does not invent ternary",
  noDecls.length === 0,
);
