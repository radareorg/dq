// clang folds `a >= lo && a < hi` into `cmp; ccmp; cset`. The materialized
// flag must read as the short-circuit comparison, not as the raw
// `(vf ^ nf)` that ccmp's flag writes leave behind.
import { AssignmentNode, ConditionalExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConditionalExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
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
  reg_info: ["x0", "x1", "x2", "x8"].flatMap((name, i) => [
    { name, size: 64, offset: i * 64 },
    { name: `w${name.slice(1)}`, size: 32, offset: i * 64, parent: name },
  ]).concat([{ name: "sp", size: 64, offset: 512 }] as any),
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

function op(
  addr: number,
  opcode: IROpcode,
  mnemonic: string,
  operands: Array<IRRegister | IRConstant>,
  disasm: string,
): IRInstruction {
  const inst = new IRInstruction(
    addr,
    addr + 4,
    opcode,
    operands,
    undefined,
    undefined,
    mnemonic,
  );
  (inst as any).disasm = disasm;
  return inst;
}

function materialize(nzcv: number, cc1: string, cc2: string): string {
  const cmp = op(
    0x1000,
    IROpcode.Cmp,
    "cmp",
    [reg("x0"), reg("x1")],
    "cmp x0, x1",
  );
  const ccmp = op(
    0x1004,
    IROpcode.Invalid,
    "ccmp",
    [reg("x0"), reg("x2"), new IRConstant(nzcv, 64)],
    `ccmp x0, x2, ${nzcv}, ${cc1}`,
  );
  ccmp.setsFlags = true;
  const cset = op(
    0x1008,
    IROpcode.Cmov,
    "cset",
    [reg("w8")],
    `cset w8, ${cc2}`,
  );
  cset.expr = new AssignExpression(
    new RegisterExpression(reg("w8")),
    new ConditionalExpression(
      new RegisterExpression(reg("nf")),
      new ConstantExpression(new IRConstant(1, 32)),
      new ConstantExpression(new IRConstant(0, 32)),
    ),
  );
  (cset as any).condCode = cc2;
  const insts = [cmp, ccmp, cset];
  const node = mapperFor(insts).mapInstruction(cset) as AssignmentNode;
  const value = node?.value;
  return value instanceof ConditionalExpr ? value.condition.toString() : "";
}

const and = materialize(0, "ge", "lt");
assert(
  "cmp; ccmp #0, ge; cset lt is (x0 >= x1) && (x0 < x2)",
  /^\(\(x0 >= x1\) && \(x0 < x2\)\)$/.test(and),
);
const or = materialize(8, "lt", "lt");
assert(
  "cmp; ccmp #8, lt; cset lt is !(x0 < x1) || (x0 < x2)",
  /^\(\(x0 >= x1\) \|\| \(x0 < x2\)\)$/.test(or),
);
assert("no flag registers leak", !/\b[nzcv]f\b/.test(and + or));
console.log("ccmp-cset: all assertions passed");
