// Loads and stores do not touch NZCV: `tst x1, imm; stp x0, x1, [sp];
// csel` and `cmp; ldr; csel` must still recover the comparison. A store in
// between invalidates a comparison operand that was itself loaded.
import { AssignmentNode, ConditionalExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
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

const profile = {
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
  reg_info: ["x0", "x1", "x2", "x3", "x8", "x9"].flatMap((name, i) => [
    { name, size: 64, offset: i * 64 },
    { name: `w${name.slice(1)}`, size: 32, offset: i * 64, parent: name },
  ]).concat([{ name: "sp", size: 64, offset: 1024 }] as any).map((r) => ({
    ...r,
    type_str: "gpr",
  })),
};
const r2 = { getRegisterProfile: () => profile } as any;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
function mapperFor(
  instructions: IRInstruction[],
  basicBlocks?: Map<number, IRBasicBlock>,
): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
    arch: callArgRecovery.archModel(),
    currentFunctionParams: [],
  });
  return new InstructionMapper({
    r2,
    currentInsts: instructions,
    basicBlocks,
    instructionBlocks: basicBlocks &&
      new Map(
        [...basicBlocks.values()].flatMap((b) =>
          b.instructions.map((i) => [i.addr, b.addr] as const)
        ),
      ),
    exprMapper,
    callArgRecovery,
    currentFunctionParams: [],
  });
}
const slot = (offset: number) =>
  new MemoryExpression(new IRMemoryRef(reg("sp"), offset, undefined, 1, 64));
const inst = (
  addr: number,
  opcode: IROpcode,
  mnemonic: string,
  operands: any[],
  expr?: any,
) =>
  new IRInstruction(
    addr,
    addr + 4,
    opcode,
    operands,
    expr,
    undefined,
    mnemonic,
  );
const load = (addr: number, dst: string, offset: number) =>
  inst(
    addr,
    IROpcode.Assign,
    "ldr",
    [reg(dst), slot(offset).memref],
    new AssignExpression(new RegisterExpression(reg(dst)), slot(offset)),
  );
const store = (addr: number, src: string, offset: number) =>
  inst(
    addr,
    IROpcode.Assign,
    "str",
    [reg(src), slot(offset).memref],
    new AssignExpression(slot(offset), new RegisterExpression(reg(src))),
  );
const csel = (addr: number) => {
  const node = inst(addr, IROpcode.Cmov, "csel", [
    reg("x9"),
    reg("x2"),
    reg("x3"),
  ]);
  (node as any).condCode = "lt";
  return node;
};
const condition = (insts: IRInstruction[]) => {
  const node = mapperFor(insts).mapInstruction(insts.at(-1)!) as
    | AssignmentNode
    | undefined;
  return node?.value instanceof ConditionalExpr
    ? node.value.condition.toString()
    : "";
};

const cmp = inst(0x1000, IROpcode.Cmp, "cmp", [reg("x0"), reg("x1")]);
assert(
  "cmp; ldr; csel recovers x0 < x1",
  condition([cmp, load(0x1004, "x8", 16), csel(0x1008)]) === "(x0 < x1)",
);
assert(
  "cmp; str; csel recovers x0 < x1",
  condition([cmp, store(0x1004, "x2", 16), csel(0x1008)]) === "(x0 < x1)",
);

const subs = inst(
  0x1004,
  IROpcode.Invalid,
  "subs",
  [reg("x8"), reg("x8"), reg("x1")],
  new AssignExpression(
    new RegisterExpression(reg("x8")),
    new BinaryOpExpression(
      "-",
      new RegisterExpression(reg("x8")),
      new RegisterExpression(reg("x1")),
    ),
  ),
);
subs.setsFlags = true;
const loaded = condition([load(0x1000, "x8", 16), subs, csel(0x1008)]);
assert("a loaded operand is compared as the slot", /sp|var_/.test(loaded));
const stale = condition([
  load(0x1000, "x8", 16),
  subs,
  store(0x1008, "x2", 16),
  csel(0x100c),
]);
assert(
  "a store between subs and csel keeps the loaded operand from going stale",
  !/sp|var_/.test(stale),
);
const selectZero = (addr: number, code: string) => {
  const node = csel(addr);
  (node as any).condCode = code;
  return node;
};
assert(
  "a store cannot invalidate Z from a stored difference",
  condition([
    load(0x1000, "x8", 16),
    subs,
    store(0x1008, "x2", 16),
    selectZero(0x100c, "ne"),
  ]) === "(x8 != 0)",
);
assert(
  "overwriting the W view invalidates the stored X result",
  !condition([subs, load(0x1008, "w8", 24), selectZero(0x100c, "ne")]).includes(
    "x8",
  ),
);
for (const [mnemonic, op] of [["adds", "+"], ["ands", "&"]]) {
  const one = new IRConstant(1, 32);
  const alu = inst(
    0x2000,
    IROpcode.Invalid,
    mnemonic,
    [reg("w8"), reg("w8"), one],
    new AssignExpression(
      new RegisterExpression(reg("w8")),
      new BinaryOpExpression(
        op,
        new RegisterExpression(reg("w8")),
        new ConstantExpression(one),
      ),
    ),
  );
  alu.setsFlags = true;
  const branch = inst(0x2008, IROpcode.CJmp, "b.eq", [
    new IRConstant(0x2030, 64),
  ]);
  const result = mapperFor([alu, store(0x2004, "x2", 24), branch])
    .recoverBranchCondition(branch);
  assert(
    mnemonic + " tests the stored low word across a store",
    result?.toString() === "((uint32_t)w8 == 0)",
  );
  assert(
    mnemonic + " select also respects W wraparound",
    condition([alu, selectZero(0x2004, "ne")]) === "((uint32_t)w8 != 0)",
  );
}
{
  const cmp = inst(0x3000, IROpcode.Cmp, "cmp", [reg("x8"), reg("x9")]);
  const first = inst(0x3004, IROpcode.CJmp, "ble", [
    new IRConstant(0x3040, 64),
  ]);
  const second = inst(0x3040, IROpcode.CJmp, "bge", [
    new IRConstant(0x3050, 64),
  ]);
  const start = new IRBasicBlock(cmp.addr),
    tail = new IRBasicBlock(second.addr);
  start.addInstruction(cmp);
  start.addInstruction(first);
  start.addSuccessor(tail);
  tail.addInstruction(second);
  const blocks = new Map([[start.addr, start], [tail.addr, tail]]);
  const recover = () =>
    mapperFor([cmp, first, load(0x3008, "x9", 16), second], blocks)
      .recoverBranchCondition(second)?.toString();
  assert(
    "the second signed branch inherits CMP on the unique direct edge",
    recover() === "(x8 >= x9)",
  );
  new IRBasicBlock(0x3020).addSuccessor(tail);
  assert("a join can carry different flags", recover() !== "(x8 >= x9)");
}
{
  const ptr = reg("x9"), bound = reg("w9"), i = reg("w8");
  const field = new IRMemoryRef(ptr, 12, undefined, 1, 32);
  const read = inst(
    0x4000,
    IROpcode.Assign,
    "ldr",
    [bound, field],
    new AssignExpression(
      new RegisterExpression(bound),
      new MemoryExpression(field),
    ),
  );
  const compare = inst(
    0x4004,
    IROpcode.Sub,
    "subs",
    [i, i, bound],
    new AssignExpression(
      new RegisterExpression(i),
      new BinaryOpExpression(
        "-",
        new RegisterExpression(i),
        new RegisterExpression(bound),
      ),
    ),
  );
  compare.setsFlags = true;
  const branch = inst(0x4008, IROpcode.CJmp, "b.gt", [
    new IRConstant(0x4020, 64),
  ]);
  const condition = mapperFor([load(0x3ffc, "w8", 4), read, compare, branch])
    .recoverBranchCondition(branch);
  assert(
    "the loaded W view replaces the X base only once",
    !!condition?.toString().includes("w9") &&
      condition.integer?.signed === true,
  );
}
console.log("flags-across-memory: all assertions passed");
