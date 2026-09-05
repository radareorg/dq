// A `cset` after a result-keeping `subs` must recover the comparison of the
// operands as they were before the subtraction overwrote its destination.
// r2 lists only the destination as a structured operand of `cset`; the arms
// come from the lifted ESIL (`cond ? 1 : 0`).
import {
  AssignmentNode,
  ConditionalExpr,
  ConstExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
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

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "R0", reg: "x0" },
    { role_str: "SP", reg: "sp" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64 },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { name: "x8", size: 64, offset: 128 },
    { name: "w8", size: 32, offset: 128, parent: "x8" },
    { name: "x9", size: 64, offset: 192 },
    { name: "w9", size: 32, offset: 192, parent: "x9" },
    { name: "sp", size: 64, offset: 256 },
  ],
};
const r2 = { getRegisterProfile: () => arm64Profile } as any;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);

function mapperFor(instructions: IRInstruction[]): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(r2);
  const parameters = [{ name: "arg1" }];
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
    arch: callArgRecovery.archModel(),
    currentFunctionParams: parameters,
  });
  return new InstructionMapper({
    r2,
    currentInsts: instructions,
    exprMapper,
    callArgRecovery,
    currentFunctionParams: parameters,
  });
}

const load = (addr: number, dst: string, offset: number) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [reg(dst), new IRMemoryRef(reg("sp"), offset, undefined, 1, 32)],
    new AssignExpression(
      new RegisterExpression(reg(dst)),
      new MemoryExpression(
        new IRMemoryRef(reg("sp"), offset, undefined, 1, 32),
      ),
    ),
    undefined,
    "ldr",
  );
const subs = new IRInstruction(
  0x1008,
  0x100c,
  IROpcode.Invalid,
  [reg("w8"), reg("w8"), reg("w9")],
  new AssignExpression(
    new RegisterExpression(reg("w8")),
    new BinaryOpExpression(
      "-",
      new RegisterExpression(reg("w8")),
      new RegisterExpression(reg("w9")),
    ),
  ),
  undefined,
  "subs",
);
subs.setsFlags = true;
const cset = new IRInstruction(
  0x100c,
  0x1010,
  IROpcode.Cmov,
  [reg("w8")],
  new AssignExpression(
    new RegisterExpression(reg("w8")),
    new ConditionalExpression(
      new BinaryOpExpression(
        "^",
        new RegisterExpression(reg("vf")),
        new RegisterExpression(reg("nf")),
      ),
      new ConstantExpression(new IRConstant(1, 32)),
      new ConstantExpression(new IRConstant(0, 32)),
    ),
  ),
  undefined,
  "cset",
);
(cset as any).condCode = "ge";

const insts = [load(0x1000, "w8", 0xc), load(0x1004, "w9", 0x14), subs, cset];
const result = mapperFor(insts).mapInstruction(cset) as AssignmentNode;
const value = result?.value as ConditionalExpr;
assert(
  "cset with a single structured operand still maps to a conditional",
  result instanceof AssignmentNode && value instanceof ConditionalExpr,
);
const condition = value.condition.toString();
assert(
  "the condition compares the pre-subtraction operands (memory loads)",
  / >= /.test(condition) && !/\bw8\b/.test(condition) &&
    /sp|var_/.test(condition),
);
assert(
  "the arms are the lifted 1/0 constants",
  value.whenTrue instanceof ConstExpr && value.whenTrue.value === 1 &&
    value.whenFalse instanceof ConstExpr && value.whenFalse.value === 0,
);
console.log("instruction-mapper-cset: all assertions passed");
