// test/ternary-synthesizer-test.ts
// Focused tests for fact-backed ternary synthesis.

import { mapperFor } from "./fixtures/instruction-mapper.ts";
import { TernarySynthesizer } from "../src/structurer/TernarySynthesizer.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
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
  dst: IRExpression,
  src: IRExpression,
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
  inst.jump = target;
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
csel.condCode = "gt";

const synthesizer = new TernarySynthesizer();
const context = {
  arch: ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }],
    reg_info: [
      ...["x0", "x1", "x8", "x9", "x10", "x11"].map((name, index) => ({
        name,
        size: 64,
        offset: index * 64,
      })),
      { name: "w10", size: 32, offset: 256 },
      { name: "part10", size: 16, offset: 256 },
      { name: "saved", size: 64, offset: 192, parent: "x9" },
      { name: "part", size: 16, offset: 192, parent: "x9" },
      { name: "sp", size: 64, offset: 384 },
    ],
  }),
  mapExprFn: (expr: IRExpression): ExprNode => {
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
    throw Error(`unexpected expression ${expr}`);
  },
  mapOperandFn: (op: IROperand): ExprNode => {
    if (op instanceof IRRegister && op.name === "x0") {
      return new VarRefExpr([0, 0], "argc");
    }
    if (op instanceof IRConstant) return new ConstExpr([0, 0], op.value);
    return new VarRefExpr([0, 0], String(op));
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
assert(
  "the initializer belongs at the store",
  decls[0].addrRange[0] === 0x1010,
);
assert(
  "string alternatives use char pointers",
  decls[0].typeDesc.name === "char *",
);
const init = decls[0].initializer;
const [aliasDecl] = new TernarySynthesizer().synthesizeFromSlots(
  [assign(0x1000, regExpr("saved"), argvLoad), ...conditionalStore.slice(1)],
  new StackSlotNameMap(),
  context,
);
assert(
  "a profile-only alias supplies the selected value",
  aliasDecl?.initializer instanceof ConditionalExpr &&
    aliasDecl.initializer.whenTrue instanceof ArrayAccessExpr,
);
const [overlapDecl] = new TernarySynthesizer().synthesizeFromSlots(
  [
    conditionalStore[0],
    assign(0x1002, new RegisterExpression(reg("part", 16)), numConst(0)),
    ...conditionalStore.slice(1),
  ],
  new StackSlotNameMap(),
  context,
);
assert(
  "a write to a narrower alias blocks the earlier value",
  !(overlapDecl?.initializer instanceof ConditionalExpr) ||
    overlapDecl.initializer.whenTrue instanceof VarRefExpr,
);
if (!(init instanceof ConditionalExpr)) {
  throw Error("missing select initializer");
}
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
branch.condCode = "lt";
branch.jump = 0x3010;
branch.fail = 0x3008;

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
const diamondInit = diamondDecls[0].initializer;
if (!(diamondInit instanceof ConditionalExpr)) {
  throw Error("missing diamond initializer");
}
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

function storeAfterSelect(between: IRInstruction[]): IRInstruction[] {
  return [
    ...conditionalStore.slice(0, -1),
    ...between,
    assign(
      0x1040,
      new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
      regExpr("x10"),
    ),
  ];
}

function assertRejected(name: string, insts: IRInstruction[]): void {
  const synth = new TernarySynthesizer();
  const names = new StackSlotNameMap();
  const decls = synth.synthesizeFromSlots(insts, names, context);
  assert(
    `${name}: no synthesized declaration or consumed instructions`,
    decls.length === 0 && synth.consumedInstructionAddrs().size === 0 &&
      names.size === 0,
  );
  const original = new ConstExpr([0, 0], "original");
  const declaration = new VariableDeclNode(
    [0, 0],
    "arg",
    { kind: TypeKind.Primitive, name: "int64_t" },
    original,
  );
  const statements = [declaration];
  synth.updateDeclWithTernary(statements, insts, names, context);
  assert(
    `${name}: rejected post-pass preserves declarations and consumption`,
    statements.length === 1 && declaration.initializer === original &&
      synth.consumedInstructionAddrs().size === 0,
  );
}

assertRejected(
  "overwrite after select",
  storeAfterSelect([assign(0x1010, regExpr("x10"), numConst(42))]),
);

for (const name of ["w10", "part10"]) {
  assertRejected(
    `alias overwrite (${name})`,
    storeAfterSelect([assign(0x1010, regExpr(name), numConst(42))]),
  );
}

const multipleWrites = assign(0x1010, regExpr("x11"), numConst(7));
multipleWrites.exprs = [
  new AssignExpression(regExpr("x10"), numConst(42)),
  multipleWrites.expr!,
];
assertRejected(
  "earlier effect overwrites destination",
  storeAfterSelect([multipleWrites]),
);

const operandWrite = new IRInstruction(0x1010, 0x1014, IROpcode.Add, [
  reg("x10"),
  new IRConstant(42, 64),
]);
assertRejected(
  "operand-only destination write",
  storeAfterSelect([operandWrite]),
);

for (
  const [name, instruction] of [
    ["call", new IRInstruction(0x1010, 0x1014, IROpcode.Call)],
    ["return", new IRInstruction(0x1010, 0x1014, IROpcode.Ret)],
    [
      "unknown effect",
      new IRInstruction(
        0x1010,
        0x1014,
        IROpcode.Invalid,
        [],
        new UnknownEffectExpression("unsupported", ["custom"]),
      ),
    ],
    [
      "conditional effect",
      new IRInstruction(
        0x1010,
        0x1014,
        IROpcode.Assign,
        [],
        new ConditionalEffectExpression(numConst(1), [
          new AssignExpression(regExpr("x10"), numConst(42)),
        ]),
      ),
    ],
    ["unconditional jump", jump(0x1010, 0x1040)],
    [
      "unrecovered conditional branch",
      new IRInstruction(0x1010, 0x1014, IROpcode.CJmp),
    ],
    [
      "unsupported newer select",
      new IRInstruction(0x1010, 0x1014, IROpcode.Cmov, [reg("x10")]),
    ],
  ] as const
) {
  assertRejected(name, storeAfterSelect([instruction]));
}

const partiallyLifted = assign(0x1010, regExpr("x11"), numConst(7));
partiallyLifted.unlifted = ["custom"];
assertRejected(
  "partially lifted instruction",
  storeAfterSelect([partiallyLifted]),
);

const multiEffectStore = storeAfterSelect([]);
const finalStore = multiEffectStore.at(-1)!;
finalStore.exprs = [
  new AssignExpression(regExpr("x10"), numConst(42)),
  finalStore.expr!,
];
assertRejected("store instruction also overwrites source", multiEffectStore);

const partialStore = storeAfterSelect([]);
partialStore.at(-1)!.unlifted = ["unsupported_store_effect"];
assertRejected("partially lifted store", partialStore);

const diamondWithOverwrite = [
  ...diamondStore.slice(0, -1),
  assign(0x3018, regExpr("x8"), numConst(42)),
  assign(
    0x301c,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x8"),
  ),
];
assertRejected("overwrite in diamond shared tail", diamondWithOverwrite);

const selectInDiamond = [
  ...diamondStore.slice(0, -1),
  new IRInstruction(0x3018, 0x301c, IROpcode.Cmov, [reg("x8")]),
  assign(
    0x301c,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x8"),
  ),
];
assertRejected(
  "unsupported select cannot fall back to an older diamond",
  selectInDiamond,
);

const unrelatedWrites = storeAfterSelect([
  assign(0x1010, regExpr("x11"), numConst(42)),
]);
const accepted = new TernarySynthesizer();
const unrelatedDecls = accepted.synthesizeFromSlots(
  unrelatedWrites,
  new StackSlotNameMap(),
  context,
);
assert(
  "unrelated register write preserves valid select recovery",
  unrelatedDecls.length === 1 &&
    accepted.consumedInstructionAddrs().has(csel.addr) &&
    !accepted.consumedInstructionAddrs().has(0x1010),
);

const unrelatedSelect = new IRInstruction(0x1010, 0x1014, IROpcode.Cmov, [
  reg("x11"),
  reg("x9"),
  reg("x8"),
]);
unrelatedSelect.condCode = "gt";
assert(
  "unrelated conditional destination preserves select recovery",
  new TernarySynthesizer().synthesizeFromSlots(
    storeAfterSelect([unrelatedSelect]),
    new StackSlotNameMap(),
    context,
  ).length === 1,
);

const newerSelect = new IRInstruction(0x1010, 0x1014, IROpcode.Cmov, [
  reg("x10"),
  reg("x8"),
  reg("x9"),
]);
newerSelect.condCode = "gt";
const newest = new TernarySynthesizer();
const newestDecls = newest.synthesizeFromSlots(
  storeAfterSelect([newerSelect]),
  new StackSlotNameMap(),
  context,
);
assert(
  "nearest valid select supplies the initializer",
  newestDecls.length === 1 &&
    newestDecls[0].initializer instanceof ConditionalExpr &&
    newestDecls[0].initializer.whenTrue.toString() === '"World"' &&
    newest.consumedInstructionAddrs().has(0x1010) &&
    !newest.consumedInstructionAddrs().has(csel.addr),
);

const diamondWithUnrelatedWrite = [
  ...diamondStore.slice(0, -1),
  assign(0x3018, regExpr("x11"), numConst(42)),
  assign(
    0x301c,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x8"),
  ),
];
assert(
  "unrelated shared-tail write preserves a valid diamond",
  new TernarySynthesizer().synthesizeFromSlots(
    diamondWithUnrelatedWrite,
    new StackSlotNameMap(),
    context,
  ).length === 1,
);

const cmovWithEffects = new IRInstruction(
  csel.addr,
  csel.endAddr,
  csel.opcode,
  csel.operands,
  new ConditionalEffectExpression(numConst(1), [
    new AssignExpression(regExpr("x10"), regExpr("x9")),
  ], [new AssignExpression(regExpr("x10"), regExpr("x8"))]),
);
cmovWithEffects.condCode = "gt";
const effectSelect = [
  ...conditionalStore.slice(0, 3),
  cmovWithEffects,
  conditionalStore.at(-1)!,
];

function mapSelect(inst: IRInstruction) {
  return mapperFor(context.arch, [cmp, inst]).mapInstructionStmts(inst);
}
const liftedSelect = new IRInstruction(
  csel.addr,
  csel.endAddr,
  IROpcode.Cmov,
  [reg("x10")],
  new AssignExpression(
    regExpr("x10"),
    new ConditionalExpression(
      regExpr("zf"),
      regExpr("x9"),
      stringConst("lifted"),
    ),
  ),
);
liftedSelect.sourceCondition = new VarRefExpr([0, 0], "ready");
const [liftedDecl] = new TernarySynthesizer().synthesizeFromSlots(
  [conditionalStore[0], liftedSelect, conditionalStore.at(-1)!],
  new StackSlotNameMap(),
  context,
);
const liftedInit = liftedDecl?.initializer;
assert(
  "an initializer uses a source predicate and the lifted values alone",
  liftedInit instanceof ConditionalExpr &&
    liftedInit.condition === liftedSelect.sourceCondition &&
    liftedInit.whenTrue instanceof ArrayAccessExpr &&
    liftedInit.whenFalse instanceof ConstExpr &&
    liftedInit.whenFalse.value === "lifted",
);
const fromMemory = new IRInstruction(csel.addr, csel.endAddr, IROpcode.Cmov, [
  reg("x10"),
  new IRMemoryRef(reg("x1"), 8),
  reg("x8"),
]);
fromMemory.condCode = csel.condCode;
assertRejected("do not replay a memory operand in a later initializer", [
  ...conditionalStore.slice(0, 3),
  fromMemory,
  conditionalStore.at(-1)!,
]);
const [single] = mapSelect(cmovWithEffects);
assert(
  "a single conditional write maps to a select",
  single instanceof AssignmentNode && single.value instanceof ConditionalExpr,
);

const clear = new AssignExpression(regExpr("x11"), numConst(0));
const withClear = new IRInstruction(
  csel.addr,
  csel.endAddr,
  csel.opcode,
  csel.operands,
  clear,
);
withClear.condCode = csel.condCode;
withClear.exprs = [
  new AssignExpression(
    regExpr("x10"),
    new ConditionalExpression(regExpr("zf"), regExpr("x9"), regExpr("x8")),
  ),
  clear,
];
const [selected, cleared] = mapSelect(withClear);
assert(
  "a trailing write preserves the select comparison and both assignments",
  selected instanceof AssignmentNode &&
    selected.value instanceof ConditionalExpr &&
    selected.value.condition instanceof BinaryExpr &&
    !selected.value.condition.toString().includes("zf") &&
    cleared instanceof AssignmentNode && cleared.target instanceof VarRefExpr &&
    cleared.target.name === "x11",
);

const device = new IRMemoryRef(reg("x0"), 0, undefined, 1, 32);
device.hardwareRegister = { name: "STATUS", address: 0, bits: 32, fields: [] };
for (
  const input of [
    new MemoryExpression(device),
    new OpaqueValueExpression("operation", "unknown effects"),
  ]
) {
  const producer = new IRInstruction(
    csel.addr,
    csel.endAddr,
    IROpcode.Cmov,
    csel.operands,
    new ConditionalEffectExpression(numConst(1), [
      new AssignExpression(regExpr("x10"), input),
    ]),
  );
  producer.condCode = "gt";
  assertRejected("select contains an observable or opaque value", [
    ...conditionalStore.slice(0, 3),
    producer,
    conditionalStore.at(-1)!,
  ]);
  assert(
    "preserve the conditional read",
    mapSelect(producer)[0] instanceof IfNode,
  );
}
assert(
  "select's own conditional effects do not block valid recovery",
  new TernarySynthesizer().synthesizeFromSlots(
    effectSelect,
    new StackSlotNameMap(),
    context,
  ).length === 1,
);

for (
  const [name, extra] of [
    [
      "memory store",
      new AssignExpression(
        new MemoryExpression(new IRMemoryRef(reg("x0"), 0)),
        numConst(99),
      ),
    ],
    [
      "other-register write",
      new AssignExpression(regExpr("x11"), numConst(99)),
    ],
    [
      "duplicate destination write",
      new AssignExpression(regExpr("x10"), numConst(99)),
    ],
  ] as const
) {
  const producer = new IRInstruction(
    csel.addr,
    csel.endAddr,
    csel.opcode,
    csel.operands,
    new ConditionalEffectExpression(numConst(1), [
      new AssignExpression(regExpr("x10"), regExpr("x9")),
      extra,
    ], [new AssignExpression(regExpr("x10"), regExpr("x8"))]),
  );
  producer.condCode = "gt";
  assertRejected(`select arm contains extra ${name}`, [
    ...conditionalStore.slice(0, 3),
    producer,
    conditionalStore.at(-1)!,
  ]);
  const [branch] = mapSelect(producer);
  const write = branch instanceof IfNode && branch.thenBlock.statements[1];
  assert(
    `the mapper keeps the extra ${name} inside the taken arm`,
    write instanceof AssignmentNode && write.value instanceof ConstExpr &&
      write.value.value === 99 && branch instanceof IfNode &&
      branch.elseBlock?.statements.length === 1,
  );
  producer.expr = cmovWithEffects.expr;
  producer.exprs = [extra, producer.expr!];
  const [first, second] = mapSelect(producer);
  assert(
    `the mapper keeps the unconditional ${name} before the select`,
    first instanceof AssignmentNode && first.value instanceof ConstExpr &&
      first.value.value === 99 && second instanceof IfNode,
  );
}

const nestedEffectSelect = new IRInstruction(
  csel.addr,
  csel.endAddr,
  csel.opcode,
  csel.operands,
  new ConditionalEffectExpression(numConst(1), [
    new ConditionalEffectExpression(numConst(1), [
      new AssignExpression(regExpr("x11"), numConst(99)),
    ], [new AssignExpression(regExpr("x10"), regExpr("x9"))]),
  ], [new AssignExpression(regExpr("x10"), regExpr("x8"))]),
);
nestedEffectSelect.condCode = "gt";
assertRejected("nested select effect writes another register", [
  ...conditionalStore.slice(0, 3),
  nestedEffectSelect,
  conditionalStore.at(-1)!,
]);

const cmovFalseKeepsDestination = new IRInstruction(
  csel.addr,
  csel.endAddr,
  csel.opcode,
  [reg("x10"), reg("x9")],
  new ConditionalEffectExpression(numConst(1), [
    new AssignExpression(regExpr("x10"), regExpr("x9")),
  ]),
);
cmovFalseKeepsDestination.condCode = "gt";
assert(
  "two-operand select permits an empty false-effect arm",
  new TernarySynthesizer().synthesizeFromSlots(
    [
      ...conditionalStore.slice(0, 3),
      cmovFalseKeepsDestination,
      conditionalStore.at(-1)!,
    ],
    new StackSlotNameMap(),
    context,
  ).length === 1,
);

const preservedConsumption = new Set(accepted.consumedInstructionAddrs());
const existingInitializer = new ConstExpr([0, 0], "keep");
const existingDeclaration = new VariableDeclNode(
  [0, 0],
  "arg",
  { kind: TypeKind.Primitive, name: "int64_t" },
  existingInitializer,
);
accepted.updateDeclWithTernary(
  [existingDeclaration],
  storeAfterSelect([assign(0x1010, regExpr("x10"), numConst(42))]),
  new StackSlotNameMap(),
  context,
);
assert(
  "rejected post-pass preserves earlier successful consumption",
  existingDeclaration.initializer === existingInitializer &&
    accepted.consumedInstructionAddrs().size === preservedConsumption.size &&
    [...preservedConsumption].every((addr) =>
      accepted.consumedInstructionAddrs().has(addr)
    ),
);

const liftedDiamond = diamondStore.map((inst) => {
  if (inst.addr !== 0x3010) return inst;
  const lifted = assign(inst.addr, regExpr("x8"), stringConst("World"));
  lifted.opcode = IROpcode.Invalid;
  return lifted;
});
assert(
  "fully lifted unfamiliar mnemonics retain ternary recovery",
  synthesizer.synthesizeFromSlots(
    liftedDiamond,
    new StackSlotNameMap(),
    context,
  ).length === 1,
);
liftedDiamond[4].unlifted = ["unsupported_esil"];
assert(
  "partially lifted unfamiliar mnemonics remain barriers",
  synthesizer.synthesizeFromSlots(
    liftedDiamond,
    new StackSlotNameMap(),
    context,
  ).length === 0,
);

const liftedBranch = new IRInstruction(
  branch.addr,
  branch.endAddr,
  IROpcode.CJmp,
  branch.operands,
  new ConditionalEffectExpression(regExpr("zf"), [
    new AssignExpression(regExpr("pc"), numConst(0x3010)),
  ], []),
);
Object.assign(liftedBranch, { condCode: "lt", jump: 0x3010, fail: 0x3008 });
assert(
  "a lifted conditional program-counter write is control flow rather than an unrelated side effect",
  synthesizer.synthesizeFromSlots(
    [branchCmp, liftedBranch, ...diamondStore.slice(2)],
    new StackSlotNameMap(),
    context,
  ).length === 1,
);
const prepare = assign(
  branch.addr,
  new MemoryExpression(new IRMemoryRef(reg("x1"), 0)),
  regExpr("x11"),
);
prepare.endAddr = branch.addr;
assertRejected("the branch shares its address with a store", [
  branchCmp,
  prepare,
  liftedBranch,
  ...diamondStore.slice(2),
]);
liftedBranch.expr = new ConditionalEffectExpression(regExpr("zf"), [
  new AssignExpression(regExpr("x9"), numConst(7)),
], []);
assert(
  "conditional branches carrying unrelated writes remain barriers",
  synthesizer.synthesizeFromSlots(
    [branchCmp, liftedBranch, ...diamondStore.slice(2)],
    new StackSlotNameMap(),
    context,
  ).length === 0,
);

assertRejected("another path also writes the selected stack slot", [
  ...conditionalStore,
  assign(
    0x1014,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    regExpr("x11"),
  ),
]);
assertRejected("another path stores an immediate in the same slot", [
  ...conditionalStore,
  assign(
    0x1014,
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0)),
    numConst(0),
  ),
]);
assertRejected("a numeric selection must not introduce a pointer", [
  assign(0x1000, regExpr("x9"), numConst(7)),
  assign(0x1004, regExpr("x8"), numConst(12)),
  ...conditionalStore.slice(2),
]);
