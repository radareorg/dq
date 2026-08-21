// Stack slots become parameter references only when they hold a prologue
// spill of an untouched ABI argument register.

import { ArchModel } from "../src/arch/ArchUtils.ts";
import { MemExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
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
  TypeInfo,
} from "../src/ir/IR.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "SP", reg: "sp" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { name: "sp", size: 64, offset: 128 },
  ],
});

const sp = new IRRegister("sp", 64);
const x0 = new IRRegister("x0", 64);
const w0 = new IRRegister("w0", 32);
const x1 = new IRRegister("x1", 64);
const arg1Type = TypeInfo.pointer(new TypeInfo("char", 8));

function assignRegister(
  addr: number,
  register: IRRegister,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(register),
      new ConstantExpression(new IRConstant(1, register.size)),
    ),
  );
}

function spill(
  addr: number,
  register: IRRegister,
  offset = 16,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(sp, offset, undefined, 1, 64)),
      new RegisterExpression(register),
    ),
  );
}

function call(addr: number): IRInstruction {
  return new IRInstruction(addr, addr + 4, IROpcode.Call);
}

function mapSlot(instructions: IRInstruction[]): VarRefExpr | MemExpr {
  const mapper = new ExprMapper({
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    currentFunctionParams: [
      { name: "arg1", type: arg1Type },
      { name: "arg2" },
    ],
    getArgRegisters: () => ["x0", "x1"],
    arch,
  });
  return mapper.mapExpr(
    new MemoryExpression(new IRMemoryRef(sp, 16, undefined, 1, 64)),
  );
}

const entrySpill = mapSlot([spill(0x1000, x0), call(0x1004)]);
assert(
  "an untouched entry argument spill maps to the parameter",
  entrySpill instanceof VarRefExpr && entrySpill.name === "arg1" &&
    entrySpill.typeInfo === arg1Type,
);

const overwritten = mapSlot([
  assignRegister(0x2000, x0),
  spill(0x2004, x0),
]);
assert(
  "a written argument register is not mistaken for the function input",
  overwritten instanceof MemExpr,
);

const aliasOverwritten = mapSlot([
  assignRegister(0x3000, w0),
  spill(0x3004, x0),
]);
assert(
  "a write through a width alias clobbers the entry argument",
  aliasOverwritten instanceof MemExpr,
);

const afterCall = mapSlot([call(0x4000), spill(0x4004, x1)]);
assert(
  "a caller-clobbered argument register is not an entry spill",
  afterCall instanceof MemExpr,
);

const otherArgument = mapSlot([
  assignRegister(0x5000, x0),
  spill(0x5004, x1),
]);
assert(
  "writing one argument register does not clobber another",
  otherArgument instanceof VarRefExpr && otherArgument.name === "arg2",
);

const widthMapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => ["x0", "x1"],
  arch,
});
const vectorLoad = widthMapper.mapExpr(
  new MemoryExpression(
    new IRMemoryRef(x0, 0, undefined, 1, 32, undefined, "bytes"),
  ),
);
const legacyBitLoad = widthMapper.mapExpr(
  new MemoryExpression(new IRMemoryRef(x0, 0, undefined, 1, 64)),
);
assert(
  "explicit byte-sized memory operands preserve wide SIMD widths",
  vectorLoad instanceof MemExpr && vectorLoad.typeInfo?.size === 256,
);
assert(
  "legacy bit-sized memory operands remain unambiguous",
  legacyBitLoad instanceof MemExpr && legacyBitLoad.typeInfo?.size === 64,
);
