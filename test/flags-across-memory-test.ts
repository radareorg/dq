// Loads and stores do not touch NZCV: `tst x1, imm; stp x0, x1, [sp];
// csel` and `cmp; ldr; csel` must still recover the comparison. A store in
// between invalidates a comparison operand that was itself loaded.
import { AssignmentNode, ConditionalExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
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
  ]).concat([{ name: "sp", size: 64, offset: 1024 }] as any),
};
const r2 = { getRegisterProfile: () => profile } as any;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
function mapperFor(instructions: IRInstruction[]): InstructionMapper {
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
console.log("flags-across-memory: all assertions passed");
