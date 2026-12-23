// clang folds `a >= lo && a < hi` into `cmp; ccmp; cset`. The materialized
// flag must read as the short-circuit comparison, not as the raw
// `(vf ^ nf)` that ccmp's flag writes leave behind. Selects from the zero
// register read as the literal 0.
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
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { mapperFor } from "./fixtures/instruction-mapper.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const profile = {
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
  reg_info: [
    ...["x0", "x1", "x2", "x8"].flatMap((name, i) => [
      { name, size: 64, offset: i * 64 },
      { name: `w${name.slice(1)}`, size: 32, offset: i * 64, parent: name },
    ]),
    { name: "sp", size: 64, offset: 512 },
  ],
};
const arch = ArchModel.fromRegisterProfile(profile);
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);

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
  inst.disasm = disasm;
  return inst;
}

function materialize(
  nzcv: number,
  cc1: string,
  cc2: string,
  negative = false,
): string {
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
  if (negative) {
    cmp.mnemonic = "cmn";
    cmp.setsFlags = true;
    cmp.operands[1] = new IRConstant(5, 64);
    ccmp.mnemonic = "ccmn";
    ccmp.operands[1] = new IRConstant(7, 64);
    ccmp.condCode = cc1;
  }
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
  cset.condCode = cc2;
  const insts = [cmp, ccmp, cset];
  const node = mapperFor(arch, insts).mapInstruction(cset) as AssignmentNode;
  const value = node?.value;
  return value instanceof ConditionalExpr ? value.condition.toString() : "";
}

assert(
  "unsigned fallback uses carry and zero",
  materialize(2, "hs", "hi") === "((x0 < x1) || (x0 > x2))",
);
assert(
  "N alone cannot prove signed ordering",
  !materialize(0, "mi", "lt").includes("x0") &&
    !materialize(0, "eq", "pl").includes("x0"),
);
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

// Adjacent integer and floating comparisons in synthesized Equatable bodies.
function equality(
  fp: boolean,
  count: number,
  code: string,
  edit?: (insts: IRInstruction[]) => void,
  blocks?: Map<number, number>,
): string {
  const prefix = fp ? "d" : "x";
  const insts = Array.from({ length: count }, (_, i) => {
    const mnemonic = (fp ? "f" : "") + (i ? "ccmp" : "cmp");
    const inst = op(4 * i, IROpcode.Cmp, mnemonic, [
      reg(prefix + i),
      reg(prefix + (i + count)),
      ...(i ? [new IRConstant(0, 4)] : []),
    ], mnemonic);
    if (i) inst.condCode = "eq";
    inst.setsFlags = true;
    return inst;
  });
  const consumer = fp
    ? op(count * 4, IROpcode.CJmp, "b." + code, [], "b." + code)
    : op(count * 4, IROpcode.Cmov, "cset", [reg("w8")], "cset w8, " + code);
  if (!fp) {
    consumer.condCode = code;
    consumer.expr = new AssignExpression(
      new RegisterExpression(reg("w8")),
      new ConditionalExpression(
        new RegisterExpression(reg("zf")),
        new ConstantExpression(new IRConstant(1, 32)),
        new ConstantExpression(new IRConstant(0, 32)),
      ),
    );
  }
  insts.push(consumer);
  edit?.(insts);
  const mapper = mapperFor(arch, insts, { instructionBlocks: blocks });
  if (fp) return mapper.recoverBranchCondition(consumer)?.toString() ?? "";
  const value = (mapper.mapInstruction(consumer) as AssignmentNode)?.value;
  return value instanceof ConditionalExpr ? value.condition.toString() : "";
}

function insertSetup(ops: IRInstruction[], regName: string) {
  const setup = op(4, IROpcode.Assign, "mov", [
    reg(regName),
    new IRConstant(1, 64),
  ], "mov");
  setup.expr = new AssignExpression(
    new RegisterExpression(reg(regName)),
    new ConstantExpression(new IRConstant(1, 64)),
  );
  for (const inst of ops.slice(1)) {
    inst.addr += 4;
    inst.endAddr += 4;
  }
  ops.splice(1, 0, setup);
}
function skipped(regName: string, count = 3) {
  return equality(false, count, "ne", (ops) => {
    ops[1].condCode = ops[2].condCode = "ne";
    insertSetup(ops, regName);
  });
}
assert(
  "mixed fallbacks preserve the nested predicate",
  skipped("x1") === "(((x0 != x3) && (x1 == x4)) || (x2 != x5))",
);
assert(
  "overwriting an earlier operand invalidates the chain",
  !skipped("w0").includes("x0"),
);
assert(
  "a single ccmp also rejects stale operands",
  !skipped("w0", 2).includes("x0"),
);
assert(
  "out-of-range flags cannot become a comparison",
  !materialize(16, "ge", "lt").includes("x0"),
);
assert(
  "a mixed-width floating pair cannot be replayed",
  !equality(true, 2, "eq", (ops) => ops[1].operands[1] = reg("w1")),
);
const six = equality(false, 6, "eq");
assert(
  "six word cset tests every pair",
  six.split(" && ").length === 6 &&
    Array.from({ length: 6 }, (_, i) => six.includes(`(x${i} == x${i + 6})`))
      .every(Boolean),
);
assert(
  "fcmp and two fccmp preserve the first three fields before b.eq",
  equality(true, 3, "eq") === "(((d0 == d3) && (d1 == d4)) && (d2 == d5))",
);
assert(
  "b.ne takes the mismatch path for either coordinate",
  equality(true, 2, "ne") === "((d0 != d2) || (d1 != d3))",
);
assert(
  "a set Z fallback cannot produce a conjunction",
  !equality(true, 3, "eq", (ops) => ops[1].operands[2] = new IRConstant(4, 4)),
);
assert(
  "a different guard breaks the chain",
  !equality(true, 3, "eq", (ops) => ops[1].condCode = "ne"),
);
assert(
  "a missing instruction breaks the chain",
  !equality(true, 3, "eq", (ops) => ops.splice(1, 1)),
);
assert(
  "a join cannot inherit the previous block's comparison",
  !equality(
    true,
    3,
    "eq",
    undefined,
    new Map([[0, 0], [4, 4], [8, 4], [12, 4]]),
  ),
);

// `csel x8, xzr, x1, eq`: the zero register arm is the literal 0.
const cmp = op(0x1000, IROpcode.Cmp, "cmp", [
  reg("x0"),
  new IRConstant(1, 64),
], "cmp x0, 1");
const csel = op(0x1004, IROpcode.Cmov, "csel", [
  reg("x8"),
  new IRRegister("xzr", 64),
  reg("x1"),
], "csel x8, xzr, x1, eq");
csel.condCode = "eq";
const select = mapperFor(arch, [cmp, csel]).mapInstruction(
  csel,
) as AssignmentNode;
assert(
  "csel from xzr selects the literal zero",
  select?.value instanceof ConditionalExpr &&
    select.value.whenTrue.toString() === "0" &&
    !/xzr/.test(select.value.toString()),
);

function ordered(regName: string, flags = 0) {
  return equality(true, 2, "mi", (ops) => {
    ops[0].operands[1] = new IRConstant(0, 64);
    ops[2].condCode = "mi";
    ops[1].condCode = "gt";
    ops[1].operands[2] = new IRConstant(flags, 4);
    insertSetup(ops, regName);
  });
}
assert(
  "ordered FP guards allow independent setup",
  ordered("d1") === "((d0 > 0) && (d1 < d3))",
);
assert("overwritten FP input rejects the chain", !ordered("d0").includes("d0"));
assert(
  "do not invert an ordered FP guard when skipped N is set",
  !ordered("d1", 8).includes("d0"),
);
console.log("ccmp-cset: all assertions passed");

assert(
  "conditional negative thresholds preserve the skipped predicate",
  materialize(0, "lt", "ge", true) === "((x0 >= -5) || (x0 >= -7))",
);
assert(
  "negative thresholds reject unsigned ordering",
  !materialize(0, "lt", "lo", true).includes("-7"),
);
