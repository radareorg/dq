// A `cset` after a result-keeping `subs` must recover the comparison of the
// operands as they were before the subtraction overwrote its destination.
// r2 lists only the destination as a structured operand of `cset`; the arms
// come from the lifted ESIL (`cond ? 1 : 0`).
import {
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  MemExpr,
  VarRefExpr,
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
  type IROperand,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { mapperFor } from "./fixtures/instruction-mapper.ts";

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
const arch = ArchModel.fromRegisterProfile(arm64Profile);
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);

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
cset.condCode = "ge";

const insts = [load(0x1000, "w8", 0xc), load(0x1004, "w9", 0x14), subs, cset];
const result = mapperFor(arch, insts, {
  currentFunctionParams: [{ name: "arg1" }],
}).mapInstruction(cset) as AssignmentNode;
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
function selectValue(inst: IRInstruction, prior: IRInstruction[] = []) {
  const stmt = mapperFor(arch, [...prior, inst]).mapInstruction(inst);
  return stmt instanceof AssignmentNode && stmt.value instanceof ConditionalExpr
    ? stmt.value
    : undefined;
}

const predicate = new VarRefExpr([4, 8], "ready");
const wide = 9007199254740993n;
function move(...arms: IROperand[]) {
  const inst = new IRInstruction(4, 8, IROpcode.Cmov, [reg("x8"), ...arms]);
  inst.sourceCondition = predicate;
  return inst;
}
const immediate = selectValue(move(new IRConstant(wide, 64)));
assert(
  "a source predicate needs no mnemonic or comparison and keeps an exact immediate",
  immediate?.condition === predicate &&
    immediate.whenTrue instanceof ConstExpr &&
    immediate.whenTrue.value === wide &&
    immediate.whenFalse instanceof VarRefExpr &&
    immediate.whenFalse.name === "x8",
);
const ref = new IRMemoryRef(reg("x1"), 8, undefined, 1, 64);
const memory = selectValue(move(ref, reg("x0")));
assert("a memory operand stays a load", memory?.whenTrue instanceof MemExpr);
assert(
  "a display string cannot prove a register read",
  !selectValue(move({ toString: () => "x9" })),
);

const increment = move(reg("x0"), reg("x1"));
increment.expr = new AssignExpression(
  new RegisterExpression(reg("x8")),
  new ConditionalExpression(
    new RegisterExpression(reg("zf")),
    new ConstantExpression(new IRConstant(12, 64)),
    new BinaryOpExpression(
      "+",
      new RegisterExpression(reg("x1")),
      new ConstantExpression(new IRConstant(1, 64)),
    ),
  ),
);
const computed = selectValue(increment);
assert(
  "lifted arithmetic wins over bare operands with no spelling rule",
  computed?.condition === predicate && computed.whenTrue instanceof ConstExpr &&
    computed.whenTrue.value === 12 &&
    computed.whenFalse instanceof BinaryExpr &&
    computed.whenFalse.op === "+",
);
increment.mnemonic = "csinc";
increment.expr = undefined;
assert(
  "missing arithmetic cannot be replaced with the two source registers",
  !selectValue(increment),
);

const compare = new IRInstruction(
  0,
  4,
  IROpcode.Cmp,
  [reg("x0"), reg("x1")],
  undefined,
  undefined,
  "cmp",
);
for (const [name, signed] of [["setl", true], ["setb", false]] as const) {
  const set = new IRInstruction(
    4,
    8,
    IROpcode.Cmov,
    [reg("w8")],
    undefined,
    undefined,
    name,
  );
  const mapped = selectValue(set, [compare]);
  assert(
    `${name} preserves the comparison signedness and boolean arms`,
    mapped?.condition instanceof BinaryExpr &&
      mapped.condition.integer?.signed === signed &&
      mapped.whenTrue instanceof ConstExpr && mapped.whenTrue.value === 1 &&
      mapped.whenFalse instanceof ConstExpr && mapped.whenFalse.value === 0,
  );
}

{
  const set = new IRInstruction(
    4,
    8,
    IROpcode.Cmov,
    [reg("w8")],
    undefined,
    undefined,
    "setl",
  );
  compare.flagResult = new BinaryOpExpression(
    "-",
    new RegisterExpression(reg("x9")),
    new ConstantExpression(new IRConstant(12, 64)),
  );
  const test = selectValue(set, [compare])?.condition;
  assert(
    "the lifted comparison takes priority over stale display operands",
    test instanceof BinaryExpr && test.left instanceof VarRefExpr &&
      test.left.name === "x9" &&
      test.right instanceof ConstExpr && test.right.value === 12,
  );
  compare.flagResult = undefined;
}

// A comparison cannot replay a load from before an intervening clobber.
{
  const left = load(0xff0, "w8", 12), right = load(0x1004, "w9", 20);
  const write = new IRInstruction(
    0xff4,
    0xff8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(reg("sp"), 12, undefined, 1, 32)),
      new ConstantExpression(new IRConstant(7, 32)),
    ),
  );
  const changed = (middle: IRInstruction) =>
    selectValue(cset, [left, middle, right, subs])?.condition.toString() ?? "";
  assert(
    "a store prevents replaying the old comparison input",
    !changed(write).includes(" >= "),
  );
  assert(
    "a call prevents replaying the old comparison input",
    !changed(new IRInstruction(0xff4, 0xff8, IROpcode.Call)).includes(" >= "),
  );
  const moveBase = new IRInstruction(
    0xff4,
    0xff8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(reg("sp")),
      new RegisterExpression(reg("x1")),
    ),
  );
  assert(
    "a changed address prevents replaying the old comparison input",
    !changed(moveBase).includes(" >= "),
  );
  const gap = Array.from(
    { length: 10 },
    (_, i) => new IRInstruction(0xf00 + i, 0xf01 + i, IROpcode.Nop),
  );
  left.addr = 0xefc;
  left.endAddr = 0xf00;
  assert(
    "an unchanged load has no arbitrary instruction limit",
    selectValue(cset, [left, ...gap, right, subs])?.condition.toString()
      .includes(" >= ") === true,
  );
}

console.log("instruction-mapper-cset: all assertions passed");
