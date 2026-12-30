// Stack slots become parameter references only when they hold a prologue
// spill of an untouched ABI argument register.

import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  ConstExpr,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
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
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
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
    { role_str: "A2", reg: "x2" },
    { role_str: "A3", reg: "x3" },
    { role_str: "A4", reg: "x4" },
    { role_str: "A5", reg: "x5" },
    { role_str: "SP", reg: "sp" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { name: "x2", size: 64, offset: 128, aliases: ["w2"] },
    { name: "w2", size: 32, offset: 128, parent: "x2" },
    { name: "x3", size: 64, offset: 192, aliases: ["w3"] },
    { name: "w3", size: 32, offset: 192, parent: "x3" },
    { name: "x4", size: 64, offset: 256, aliases: ["w4"] },
    { name: "w4", size: 32, offset: 256, parent: "x4" },
    { name: "x5", size: 64, offset: 320, aliases: ["w5"] },
    { name: "w5", size: 32, offset: 320, parent: "x5" },
    { name: "s0", size: 32, offset: 384 },
    { name: "sp", size: 64, offset: 448 },
  ],
});

const sp = new IRRegister("sp", 64);
const x0 = new IRRegister("x0", 64);
const w0 = new IRRegister("w0", 32);
const x1 = new IRRegister("x1", 64);
const w5 = new IRRegister("w5", 32);
const arg1Type = TypeInfo.pointer(new TypeInfo("char", 8));

{
  const output = new IRMemoryRef(x0, 0, x1, 1, 8);
  const mapper = new ExprMapper({
    currentInsts: [
      new IRInstruction(
        0x8000,
        0x8004,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new MemoryExpression(output),
          new RegisterExpression(w5),
        ),
      ),
    ],
    localVarMap: new StackSlotNameMap(),
    currentFunctionParams: [{ name: "buffer" }, { name: "offset" }, {
      name: "value",
    }],
    getArgRegisters: () => ["x0", "x1", "w5"],
    arch,
  });
  const mapped = mapper.mapExpr(new MemoryExpression(output));
  assert(
    "an indexed output-buffer store is not mistaken for a parameter spill",
    !(mapped instanceof VarRefExpr),
  );
}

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

function mapSlot(instructions: IRInstruction[]) {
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

const mixedParams = [
  { name: "env", storage: "x0" },
  { name: "receiver", storage: "x1" },
  { name: "wide1", storage: "x2" },
  { name: "wide2", storage: "x3" },
  { name: "count", storage: "x4" },
  { name: "ratio", storage: "s0" },
  { name: "enabled", storage: "x5" },
];
const mixedMapper = new ExprMapper({
  currentInsts: [spill(0x6000, w5, 32)],
  localVarMap: new StackSlotNameMap(),
  currentFunctionParams: mixedParams,
  getArgRegisters: () => ["x0", "x1", "x2", "x3", "x4", "x5"],
  arch,
});
const mixedSpill = mixedMapper.mapExpr(
  new MemoryExpression(new IRMemoryRef(sp, 32, undefined, 1, 32)),
);
assert(
  "mixed-ABI spill uses explicit x5 storage after an s0 parameter",
  mixedSpill instanceof VarRefExpr && mixedSpill.name === "enabled",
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

const zero = widthMapper.mapExpr(
  new RegisterExpression(new IRRegister("wzr", 32)),
);
assert(
  "architectural zero registers map to integer zero",
  zero instanceof ConstExpr && zero.value === 0 && zero.typeInfo?.size === 32,
);

{
  const frame = new BinaryOpExpression(
    BinaryOperator.Sub,
    new RegisterExpression(sp),
    new ConstantExpression(new IRConstant(48, 64)),
  );
  const address = new BinaryOpExpression(
    BinaryOperator.Add,
    frame,
    new ConstantExpression(new IRConstant(16, 64)),
  );
  const regs = new Map([["sp", frame], ["x1", address]]);
  const mapper = new ExprMapper({
    arch,
    currentInsts: [],
    localVarMap: new StackSlotNameMap(arch),
    getArgRegisters: () => [],
    addressSnapshots: new Map([[4, { regs }]]),
    localVarFacts: [{
      name: "inRegister",
      kind: "local",
      confidence: "high",
      source: "afvj",
      storage: { kind: "register", register: "x1" },
      type: new TypeInfo("char *", 64, true),
    }, {
      name: "message",
      type: new TypeInfo("char *", 64, true),
      kind: "local",
      confidence: "high",
      source: "afvj",
      storage: { kind: "stack", baseRole: "stack", base: "sp", offset: 16 },
    }, {
      name: "first",
      type: new TypeInfo("char *", 64, true),
      kind: "local",
      confidence: "high",
      source: "afvj",
      storage: { kind: "stack", baseRole: "stack", base: "sp", offset: 0 },
    }],
  });
  const access = (store: boolean, bits = 64, offset = 0) => {
    const mem = new MemoryExpression(
      new IRMemoryRef(x1, offset, undefined, 1, bits),
    );
    const reg = new RegisterExpression(x0);
    const effect = store
      ? new AssignExpression(mem, reg)
      : new AssignExpression(reg, mem);
    mapper.updateContext({
      currentInstruction: new IRInstruction(4, 8, IROpcode.Assign, [], effect),
    });
    return store ? mapper.mapAssignmentTarget(mem) : mapper.mapExpr(mem);
  };
  assert(
    "saved stack pointer aliases keep reads and writes on the same local",
    access(true).toString() === "message" &&
      access(false).toString() === "message",
  );
  const commuted = new BinaryOpExpression(
    BinaryOperator.Add,
    address.right,
    frame,
  );
  regs.set("x1", commuted);
  assert(
    "a constant on the left preserves the same stack address",
    access(false).toString() === "message",
  );
  regs.set(
    "x1",
    new BinaryOpExpression(BinaryOperator.Sub, address.right, frame),
  );
  assert(
    "a constant minus the frame is not a stack offset",
    access(false) instanceof MemExpr,
  );
  regs.set("x1", address);
  const localAddress = (n: number | bigint) =>
    mapper.stackObjectAddress(
      new BinaryOpExpression(
        BinaryOperator.Add,
        new ConstantExpression(new IRConstant(n, 64)),
        new RegisterExpression(sp),
      ),
      true,
    );
  const object = localAddress(16);
  assert(
    "commuted addition names the same local object",
    object instanceof UnaryExpr && object.op === UnaryOperator.AddressOf &&
      object.operand instanceof VarRefExpr && object.operand.name === "message",
  );
  assert(
    "a displacement that cannot be represented never becomes offset zero",
    localAddress(0) instanceof UnaryExpr &&
      localAddress(9007199254740993n) === undefined,
  );
  assert(
    "partial and displaced accesses remain memory operations",
    access(true, 32) instanceof MemExpr &&
      access(false, 64, 8) instanceof MemExpr,
  );
  regs.set(
    "sp",
    new BinaryOpExpression(BinaryOperator.Sub, frame.left, frame.right),
  );
  assert(
    "a different frame definition with the same spelling cannot prove an alias",
    access(false) instanceof MemExpr,
  );
}

{
  const arch32 = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }],
    reg_info: [{ name: "sp", size: 32, offset: 0 }],
  });
  const localVarMap = new StackSlotNameMap(arch32);
  const slot = {
    kind: "stack",
    baseRole: "stack",
    base: "sp",
    offset: 12,
  } as const;
  const mapper = new ExprMapper({
    arch: arch32,
    currentInsts: [],
    localVarMap,
    getArgRegisters: () => [],
    localVarFacts: [{
      name: "counter",
      kind: "local",
      confidence: "high",
      type: TypeInfo.integer(32),
      source: "afvj",
      storage: slot,
    }],
  });
  const val = (x: number) => new ConstantExpression(new IRConstant(x, 32));
  const address = new BinaryOpExpression(
    BinaryOperator.Add,
    new RegisterExpression(new IRRegister("sp", 32)),
    val(12),
  );
  const masked = (mask: number, reverse = false) =>
    mapper.stackObjectAddress(
      new BinaryOpExpression(
        BinaryOperator.And,
        reverse ? val(mask) : address,
        reverse ? address : val(mask),
      ),
      "mapped",
    );
  assert(
    "unknown prototype requires an existing frame slot",
    !masked(0xffffffff),
  );
  localVarMap.setSlot(slot, "counter");
  assert(
    "whole register masks retain the exact frame address in either operand order",
    [masked(0xffffffff), masked(0xffffffff, true)].every((a) =>
      a instanceof UnaryExpr && a.op === UnaryOperator.AddressOf &&
      a.operand instanceof VarRefExpr && a.operand.name === "counter"
    ),
  );
  assert("truncated stack addresses are not object pointers", !masked(0xffff));
  localVarMap.setSlot(slot, "other");
  assert("conflicting slot identity remains unresolved", !masked(0xffffffff));
}

{
  const sp = new IRRegister("sp", 64);
  const localVarMap = new StackSlotNameMap(arch);
  const slot = {
    kind: "stack",
    baseRole: "stack",
    base: "sp",
    offset: 16,
  } as const;
  localVarMap.setSlot(slot, "pair");
  const layouts = new Map([["Pair", [
    { name: "x", type: "int", size: 4, offset: 0 },
    { name: "y", type: "int", size: 4, offset: 4 },
  ]]]);
  const fact = {
    name: "pair",
    kind: "local",
    confidence: "high",
    type: new TypeInfo("struct Pair", 64),
    source: "afvj",
    storage: slot,
  } as const;
  const mapper = new ExprMapper({
    arch,
    currentInsts: [],
    localVarMap,
    getArgRegisters: () => [],
    r2: {
      getStructLayouts: () => layouts,
    } as import("../src/r2/RadareInterface.ts").Radare2Interface,
    localVarFacts: [fact],
  });
  const read = (offset: number, bits: number) =>
    mapper.mapExpr(
      new MemoryExpression(new IRMemoryRef(sp, offset, undefined, 1, bits)),
    ).toString();
  const addr = new BinaryOpExpression(
    BinaryOperator.Add,
    new RegisterExpression(sp),
    new ConstantExpression(new IRConstant(16, 64)),
  );
  assert(
    "a tagged local at a member-sized access resolves to its field",
    read(16, 32) === "pair.x" && read(20, 32) === "pair.y",
  );
  assert("a full record copy keeps its base", read(16, 64) === "pair");
  assert(
    "the stack address denotes the record itself",
    mapper.stackObjectAddress(addr) instanceof UnaryExpr,
  );
  const reserve = new IRInstruction(
    4,
    8,
    IROpcode.Sub,
    [],
    new AssignExpression(
      new RegisterExpression(sp),
      new BinaryOpExpression(
        BinaryOperator.Sub,
        new RegisterExpression(sp),
        new ConstantExpression(new IRConstant(16, 64)),
      ),
    ),
  );
  const call = new IRInstruction(8, 12, IROpcode.Call);
  mapper.updateContext({ currentInsts: [reserve, call] });
  assert("entry allocation does not shift members", read(16, 32) === "pair.x");
  mapper.updateContext({ currentInsts: [call, reserve] });
  assert(
    "later outgoing space makes SP offsets ambiguous",
    read(16, 32) !== "pair.x" && !mapper.stackObjectAddress(addr),
  );
  mapper.updateContext({ currentInsts: [] });
  for (const name of ["struct Pair *", "struct Pair[2]"]) {
    mapper.updateContext({
      localVarFacts: [{ ...fact, type: new TypeInfo(name, 64) }],
    });
    assert(
      "a " + name + " is not an embedded record",
      read(16, 32) !== "pair.x" &&
        (name.endsWith("]")
          ? mapper.stackObjectAddress(addr) instanceof VarRefExpr
          : mapper.stackObjectAddress(addr) === undefined),
    );
  }
}
