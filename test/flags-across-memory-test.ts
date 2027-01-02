// Loads and stores do not touch NZCV: `tst x1, imm; stp x0, x1, [sp];
// csel` and `cmp; ldr; csel` must still recover the comparison. A store in
// between invalidates a comparison operand that was itself loaded.
import {
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { SavedComparisons } from "../src/analysis/SavedComparisons.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { mapperFor } from "./fixtures/instruction-mapper.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function comparisons(
  arch: ArchModel,
  block: IRBasicBlock,
  consumed = new Set<number>(),
) {
  const exprMapper = new ExprMapper({
    arch,
    currentInsts: block.instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const plan = new SavedComparisons(arch, (op) => exprMapper.mapOperand(op));
  plan.collect(block, consumed);
  return plan;
}

const profile = {
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
  reg_info: [
    ...["x0", "x1", "x2", "x3", "x8", "x9"].flatMap((name, i) => [
      { name, size: 64, offset: i * 64 },
      { name: `w${name.slice(1)}`, size: 32, offset: i * 64, parent: name },
    ]),
    { name: "sp", size: 64, offset: 1024 },
  ].map((r) => ({
    ...r,
    type_str: "gpr",
  })),
};
const arch = ArchModel.fromRegisterProfile(profile);
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
const slot = (offset: number) =>
  new MemoryExpression(new IRMemoryRef(reg("sp"), offset, undefined, 1, 64));
const inst = (
  addr: number,
  opcode: IROpcode,
  mnemonic: string,
  operands: IROperand[],
  expr?: IRExpression,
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
  node.condCode = "lt";
  return node;
};
const condition = (insts: IRInstruction[]) => {
  const node = mapperFor(arch, insts).mapInstruction(insts.at(-1)!) as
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
  node.condCode = code;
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
  const result = mapperFor(arch, [alu, store(0x2004, "x2", 24), branch])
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
    mapperFor(arch, [cmp, first, load(0x3008, "x9", 16), second], {
      basicBlocks: blocks,
      instructionBlocks: new Map(
        [...blocks.values()].flatMap((b) =>
          b.instructions.map((i) => [i.addr, b.addr] as const)
        ),
      ),
    })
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
  const condition = mapperFor(arch, [
    load(0x3ffc, "w8", 4),
    read,
    compare,
    branch,
  ])
    .recoverBranchCondition(branch);
  assert(
    "the loaded W view replaces the X base only once",
    !!condition?.toString().includes("w9") &&
      condition.integer?.signed === true,
  );
}

const x86 = ArchModel.fromRegisterProfile({
  reg_info: ["rax", "rdx", "rbp", "rsp"].map((name, i) => ({
    name,
    size: 64,
    offset: 64 * i,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "SP", reg: "rsp" }],
});
for (const [first, second, op] of [["jbe", "jne", "!="], ["je", "ja", ">"]]) {
  const cmp = inst(0x5000, IROpcode.Cmp, "cmp", [reg("rax"), reg("rbp")]);
  const guard = inst(0x5004, IROpcode.CJmp, first, [
    new IRConstant(0x5040, 64),
  ]);
  const branch = inst(0x5040, IROpcode.CJmp, second, [
    new IRConstant(0x5060, 64),
  ]);
  const start = new IRBasicBlock(cmp.addr),
    tail = new IRBasicBlock(branch.addr);
  start.addInstruction(cmp);
  start.addInstruction(guard);
  start.addSuccessor(tail);
  tail.addInstruction(branch);
  const mapper = mapperFor(x86, [cmp, guard, branch], {
    basicBlocks: new Map([[start.addr, start], [tail.addr, tail]]),
    instructionBlocks: new Map([[cmp.addr, start.addr], [
      guard.addr,
      start.addr,
    ], [branch.addr, tail.addr]]),
  });
  const recover = () => mapper.recoverBranchCondition(branch)?.toString();
  const expected = "(rax " + op + " rbp)";
  assert(
    first + " and " + second + " share a single register comparison",
    recover() === expected,
  );
  new IRBasicBlock(0x5020).addSuccessor(tail);
  assert("do not inherit " + first + " flags at a join", !recover());
}

for (
  const [first, second, op] of [["js", "je", "=="], ["jg", "jne", "!="], [
    "je",
    "jle",
    "<=",
  ], ["jne", "jns", ">="]]
) {
  const view = new IRRegister("eax", 32);
  const test = inst(0x6000, IROpcode.Cmp, "test", [view, view]);
  const guard = inst(0x6004, IROpcode.CJmp, first, [
    new IRConstant(0x6100, 64),
  ]);
  const branch = inst(0x6008, IROpcode.CJmp, second, [
    new IRConstant(0x6200, 64),
  ]);
  const start = new IRBasicBlock(test.addr),
    tail = new IRBasicBlock(branch.addr);
  start.addInstruction(test);
  start.addInstruction(guard);
  start.addSuccessor(tail);
  tail.addInstruction(branch);
  const mapper = mapperFor(x86, [test, guard, branch], {
    basicBlocks: new Map([[start.addr, start], [tail.addr, tail]]),
    instructionBlocks: new Map([[test.addr, start.addr], [
      guard.addr,
      start.addr,
    ], [branch.addr, tail.addr]]),
  });
  const recover = () => mapper.recoverBranchCondition(branch);
  const condition = recover();
  assert(
    first + " then " + second + " tests the same low word",
    condition?.toString() === "(eax " + op + " 0)" &&
      condition.integer?.bits === 32 &&
      condition.integer.signed === (op === "<=" || op === ">="),
  );
  test.operands[1] = reg("rax");
  assert("different views do not form a self-test", !recover());
  test.operands[1] = new IRConstant(7, 32);
  assert("masked TEST cannot be reduced to a register comparison", !recover());
  test.operands[1] = view;
  guard.setsFlags = true;
  assert("a flag write blocks inheritance", !recover());
  guard.setsFlags = false;
  new IRBasicBlock(0x6040).addSuccessor(tail);
  assert("a shared successor cannot inherit a register test", !recover());
}

for (const mode of ["before", "after", "register", "store"]) {
  const dst = reg("rax");
  const source = new MemoryExpression(
    new IRMemoryRef(reg("rdx"), 8, undefined, 1, 64),
  );
  const result = new AssignExpression(
    new RegisterExpression(dst),
    new BinaryOpExpression("-", new RegisterExpression(dst), source),
  );
  const temp = reg("sample");
  temp.temporary = true;
  const capture = new AssignExpression(
    mode === "store"
      ? slot(8)
      : new RegisterExpression(mode === "register" ? reg("rdx") : temp),
    source,
  );
  const sub = inst(0x5000, IROpcode.Sub, "sub", [dst, source.memref], result);
  sub.setsFlags = true;
  sub.exprs = mode === "after" ? [result, capture] : [capture, result];
  for (const jump of ["je", "jne"]) {
    const branch = inst(0x5004, IROpcode.CJmp, jump, [
      new IRConstant(0x5010, 64),
    ]);
    const test = mapperFor(x86, [sub, branch]).recoverBranchCondition(branch);
    const expected = jump === "je" ? "(rax == 0)" : "(rax != 0)";
    assert(
      "subtraction and " + jump + " with capture mode " + mode,
      mode === "before" ? test?.toString() === expected : !test,
    );
  }
}

for (
  const mode of [
    "neighbor",
    "alias",
    "partial",
    "wrapped",
    "different base",
    "changed base",
    "absolute",
    "ordered",
    "width mismatch",
    "barrier",
  ]
) {
  const absolute = mode === "absolute";
  const ordered = mode === "ordered" || mode === "width mismatch";
  const base = absolute ? undefined : reg("rax");
  const offset = mode === "wrapped" ? -2 : absolute ? 256 : 0;
  const src = new IRMemoryRef(base, offset, undefined, 1, 32);
  const target = new IRMemoryRef(
    mode === "different base" ? reg("rdx") : base,
    mode === "partial"
      ? 3
      : mode === "alias" || ordered || mode === "wrapped"
      ? 0
      : offset + 4,
    undefined,
    1,
    8,
  );
  const limit = ordered
    ? new IRRegister("edx", mode === "ordered" ? 32 : 16)
    : new IRConstant(12, 32);
  // A RIP displacement is relative to each instruction's own end. The
  // lifted address is the one used by the comparison and alias analysis.
  const cmp = inst(0x7000, IROpcode.Cmp, "cmp", [
    absolute ? new IRMemoryRef(reg("rip"), 2, undefined, 1, 32) : src,
    limit,
  ]);
  cmp.flagResult = new BinaryOpExpression(
    "-",
    new MemoryExpression(src),
    limit instanceof IRConstant
      ? new ConstantExpression(limit)
      : new RegisterExpression(limit),
  );
  const move = inst(
    0x7004,
    IROpcode.Assign,
    "mov",
    [],
    new AssignExpression(
      mode === "changed base"
        ? new RegisterExpression(reg("rax"))
        : new MemoryExpression(target),
      new ConstantExpression(new IRConstant(1, 8)),
    ),
  );
  if (mode === "barrier") move.unlifted = ["unknown"];
  const branch = inst(
    0x7008,
    IROpcode.CJmp,
    ordered ? "jbe" : "je",
    [],
    new ConditionalEffectExpression(
      ordered
        ? new BinaryOpExpression(
          "|",
          new RegisterExpression(new IRRegister("zf", 1)),
          new RegisterExpression(new IRRegister("cf", 1)),
        )
        : new RegisterExpression(new IRRegister("zf", 1)),
      [],
    ),
  );
  const bb = new IRBasicBlock(cmp.addr);
  for (const op of [cmp, move, branch]) bb.addInstruction(op);
  const mapper = mapperFor(x86, bb.instructions);
  const direct = mapper.recoverBranchCondition(branch);
  const saved = comparisons(x86, bb).at(cmp)?.[0];
  if (mode === "neighbor" || absolute) {
    assert(
      "reuse only a disjoint load " + mode,
      direct instanceof BinaryExpr && direct.op === "==" && !saved,
    );
  } else if (mode === "ordered") {
    assert(
      "save the unsigned comparison at its original width",
      saved?.value instanceof BinaryExpr &&
        saved.value.op === "<=" &&
        saved.value.integer?.bits === 32 &&
        saved.value.integer?.signed === false,
    );
  } else if (
    mode === "barrier" || mode === "width mismatch"
  ) {
    assert(
      "do not replay stale inputs " + mode,
      !saved &&
        (ordered
          ? direct instanceof BinaryExpr && direct.op === "|"
          : !(direct instanceof BinaryExpr)),
    );
  } else {
    assert(
      "capture before a possible overlap " + mode,
      !!saved &&
        (ordered
          ? direct instanceof BinaryExpr && direct.op === "|"
          : !(direct instanceof BinaryExpr)),
    );
  }
}

{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [{ name: "rax", size: 64, offset: 0 }, {
      name: "eax",
      size: 32,
      offset: 0,
      parent: "rax",
    }, { name: "rdx", size: 64, offset: 64 }].map((r) => ({
      ...r,
      type_str: "gpr",
    })),
  });
  const input = new IRRegister("eax", 32);
  for (
    const mode of [
      "zero",
      "nonzero",
      "sign",
      "unrelated",
      "flags",
      "call",
      "merge",
      "consumed",
      "mask",
      "partial",
      "other condition",
    ]
  ) {
    const test = inst(0x7000, IROpcode.Cmp, "test", [
      input,
      mode === "mask" ? reg("rdx") : input,
    ]);
    const gap = inst(
      0x7004,
      mode === "call" ? IROpcode.Call : IROpcode.Assign,
      mode === "call" ? "call" : "lea",
      [],
      new AssignExpression(
        new RegisterExpression(reg(mode === "unrelated" ? "rdx" : "rax")),
        new ConstantExpression(new IRConstant(12, 64)),
      ),
    );
    if (mode === "flags") gap.setsFlags = true;
    if (mode === "partial") gap.unlifted = ["unknown"];
    const select = inst(
      0x7008,
      IROpcode.Cmov,
      mode === "nonzero"
        ? "cmovne"
        : mode === "sign"
        ? "cmovs"
        : mode === "other condition"
        ? "cmovo"
        : "cmove",
      [reg("rax"), reg("rdx")],
    );
    const bb = new IRBasicBlock(test.addr);
    for (const i of [test, gap, select]) {
      if (mode !== "merge" || i !== select) bb.addInstruction(i);
    }
    const mapper = mapperFor(arch, bb.instructions);
    const saved = comparisons(
      arch,
      bb,
      new Set(mode === "consumed" ? [gap.addr] : []),
    ).at(test)?.[0];
    if (["zero", "nonzero", "sign"].includes(mode)) {
      const stmt = mapper.mapInstruction(select);
      assert(
        "capture the old low word for " + mode,
        saved?.value instanceof BinaryExpr &&
          saved.value.integer?.bits === 32 &&
          saved.value.op ===
            (mode === "sign" ? "<" : mode === "zero" ? "==" : "!=") &&
          stmt instanceof AssignmentNode &&
          stmt.value instanceof ConditionalExpr &&
          stmt.value.condition.toString().includes(saved.target.toString()),
      );
    } else {assert(
        "do not capture a select across " + mode,
        !saved && !select.sourceCondition,
      );}
  }
}

// w0 and x0 overlap. A comparison is evaluated before the write to x0,
// while the selected values are still read at CSEL.
for (const code of ["b.lt", "b.ge", "b.gt", "b.lo", "b.mi", "cbz"]) {
  const block = new IRBasicBlock(0x8000);
  const compare = inst(0x8000, IROpcode.Cmp, "cmp", [reg("w0"), reg("w1")]);
  const select = csel(0x8008);
  const branch = inst(0x800c, IROpcode.CJmp, code, []);
  for (const op of [compare, load(0x8004, "x0", 8), select, branch]) {
    block.addInstruction(op);
  }
  const plan = comparisons(arch, block);
  const saved = plan.at(compare)?.[0];
  assert(
    "preserve the signed W comparison for CSEL and " + code,
    saved?.value instanceof BinaryExpr &&
      saved.value.integer?.bits === 32 && saved.value.integer.signed === true &&
      saved.value.op === "<" && select.sourceCondition instanceof BinaryExpr &&
      select.sourceCondition.op === "!=",
  );
  const test = branch.sourceCondition;
  const second = plan.at(compare)?.[1];
  if (code === "b.lt" || code === "b.ge") {
    assert(
      "share the same signed ordering for " + code,
      plan.declarations.length === 1 && test instanceof BinaryExpr &&
        test.left.toString() === saved?.target.toString() &&
        test.op === (code === "b.ge" ? "==" : "!="),
    );
  } else if (code === "cbz") {
    assert(
      "a direct branch reads no flags",
      !test && plan.declarations.length === 1,
    );
  } else {
    assert(
      "keep distinct conditions for " + code,
      plan.declarations.length === 2 && test instanceof BinaryExpr &&
        !!second &&
        test.left.toString() === second.target.toString() &&
        second.target.toString() !== saved?.target.toString() &&
        second.value instanceof BinaryExpr &&
        second.value.op === (code === "b.gt" ? ">" : "<") &&
        second.value.integer?.signed === (code !== "b.lo"),
    );
  }
  plan.restore();
  assert(
    "restore all uses after " + code,
    !select.sourceCondition && !branch.sourceCondition && !plan.at(compare),
  );
}

for (const code of ["b.ne", "b.mi", "b.ge", "b.hi", "cbz"]) {
  const block = new IRBasicBlock(0x8100);
  const test = inst(0x8100, IROpcode.Cmp, "tst", [reg("w0"), reg("w0")]);
  const branch = inst(0x8108, IROpcode.CJmp, code, []);
  for (const op of [test, load(0x8104, "x0", 16), branch]) {
    block.addInstruction(op);
  }
  const predicate = comparisons(arch, block).at(test)?.[0].value;
  assert(
    "TST only supplies sign and zero for " + code,
    code === "b.ne" || code === "b.mi"
      ? predicate instanceof BinaryExpr &&
        predicate.op === (code === "b.mi" ? "<" : "!=") &&
        predicate.integer?.bits === 32
      : !predicate && !branch.sourceCondition,
  );
}

{
  const block = new IRBasicBlock(0x8200);
  const compare = inst(0x8200, IROpcode.Cmp, "cmp", [reg("x9"), reg("x1")]);
  const select = csel(0x8204), branch = inst(0x8208, IROpcode.CJmp, "b.lt", []);
  for (const op of [compare, select, branch]) block.addInstruction(op);
  const plan = comparisons(arch, block);
  assert(
    "a select writes its destination after it consumes the comparison",
    !select.sourceCondition && !!branch.sourceCondition && !!plan.at(compare),
  );
}

{
  const block = new IRBasicBlock(0x8300);
  const memory = new IRMemoryRef(reg("rax"), 8, reg("rdx"), 4, 64);
  const compare = inst(0x8300, IROpcode.Cmp, "cmp", [reg("rcx"), memory]);
  const branch = inst(0x8308, IROpcode.CJmp, "ja", []);
  for (const op of [compare, load(0x8304, "rdx", 8), branch]) {
    block.addInstruction(op);
  }
  const predicate = comparisons(x86, block).at(compare)?.[0].value;
  assert(
    "an overwritten index invalidates a right-hand load",
    predicate instanceof BinaryExpr && predicate.op === ">" &&
      predicate.integer?.signed === false &&
      predicate.right.toString().includes("rdx"),
  );
}

for (
  const [model, mnemonic, input] of [
    [arch, "tst", reg("w0")],
    [x86, "test", new IRRegister("al", 8)],
  ] as const
) {
  const block = new IRBasicBlock(0x8400);
  const mask = new IRConstant(5, input.size);
  const test = inst(0x8400, IROpcode.Cmp, mnemonic, [input, mask]);
  test.flagResult = new BinaryOpExpression(
    "-",
    new BinaryOpExpression(
      "&",
      new RegisterExpression(input),
      new ConstantExpression(mask),
    ),
    new ConstantExpression(new IRConstant(0, input.size)),
  );
  const overwrite = inst(
    0x8404,
    IROpcode.Assign,
    "mov",
    [],
    new AssignExpression(
      new RegisterExpression(input),
      new ConstantExpression(mask),
    ),
  );
  const use = inst(
    0x8408,
    IROpcode.CJmp,
    mnemonic === "tst" ? "b.eq" : "je",
    [],
  );
  for (const op of [test, overwrite, use]) block.addInstruction(op);
  const saved = comparisons(model, block).at(test)?.[0].value;
  assert(
    "preserve the lifted mask and input width for " + mnemonic,
    saved instanceof BinaryExpr && saved.op === "==" &&
      saved.integer?.bits === input.size &&
      saved.left instanceof BinaryExpr && saved.left.op === "&" &&
      saved.left.right.toString() === "5" && saved.right.toString() === "0",
  );
}

// A second flag consumer may share the saved result, but must never
// cause the original load to be evaluated twice.
for (const code of ["b.ge", "b.gt"]) {
  const block = new IRBasicBlock(0x8500);
  const compare = inst(0x8500, IROpcode.Cmp, "cmp", [
    slot(8).memref,
    reg("x0"),
  ]);
  const select = csel(0x8508), branch = inst(0x850c, IROpcode.CJmp, code, []);
  for (const op of [compare, store(0x8504, "x3", 8), select, branch]) {
    block.addInstruction(op);
  }
  const plan = comparisons(arch, block);
  assert(
    "read the compared slot once for CSEL and " + code,
    plan.at(compare)?.length === 1 && !!select.sourceCondition &&
      (code === "b.ge"
        ? branch.sourceCondition instanceof BinaryExpr &&
          branch.sourceCondition.op === "=="
        : !branch.sourceCondition),
  );
}

{
  const test = inst(0x8600, IROpcode.Cmp, "tst", [reg("w0"), reg("w0")]);
  const select = selectZero(0x8608, "eq");
  const mapper = mapperFor(arch, [test, load(0x8604, "x0", 8), select], {
    currentFunctionParams: [{ name: "arg1", storage: "x0" }],
  });
  const stmt = mapper.mapInstruction(select);
  assert(
    "a select tests only the low word of a wider entry argument",
    stmt instanceof AssignmentNode && stmt.value instanceof ConditionalExpr &&
      stmt.value.condition instanceof BinaryExpr &&
      stmt.value.condition.op === "==" &&
      stmt.value.condition.integer?.bits === 32 &&
      stmt.value.condition.left.toString() === "arg1" &&
      stmt.value.condition.right.toString() === "0",
  );
}

console.log("flags-across-memory: all assertions passed");
