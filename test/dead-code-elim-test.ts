import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  collectRegisterReads,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  expressionHasStateBarrier,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  someRegisterRead,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const reg = (name: string, size = 64) =>
  new RegisterExpression(new IRRegister(name, size));
const constant = (value: number) =>
  new ConstantExpression(new IRConstant(value, 64));
const definition = (name: string, value: IRExpression) =>
  new AssignExpression(reg(name), value);
function instruction(addr: number, effects: IRExpression[]): IRInstruction {
  const inst = new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    effects.at(-1),
  );
  if (effects.length > 1) inst.exprs = effects;
  return inst;
}
function eliminate(
  insts: IRInstruction[],
  arch = ArchModel.fromRegisterProfile(),
  returnRegister?: string,
  returnType?: TypeInfo,
) {
  const fn = new IRFunction("dead_effects", 0x1000, returnType);
  fn.returnRegister = returnRegister;
  const block = fn.createBlock(0x1000);
  block.instructions.push(...insts);
  new DeadCodeElimPass(arch).apply(fn);
  return block.instructions;
}

const multi = instruction(0x1000, [
  definition("r2", constant(1)),
  definition("r3", constant(2)),
]);
const explicitReturn = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Ret,
  [],
  reg("r2"),
);
const implicitResult = instruction(0x1000, [definition("result", constant(7))]);
const unused = instruction(0x1002, [definition("x0", constant(8))]);
const implicitRet = new IRInstruction(0x1004, 0x1008, IROpcode.Ret);
assert(
  "an unknown implicit return can observe either definition",
  eliminate([implicitResult, unused, implicitRet]).length === 3,
);
const known = eliminate(
  [implicitResult, unused, implicitRet],
  undefined,
  "result",
);
assert(
  "explicit storage keeps the result and permits deleting an unrelated x0",
  known.includes(implicitResult) && !known.includes(unused),
);
assert(
  "keeps a multi-effect instruction when its earlier result is live",
  eliminate([multi, explicitReturn]).includes(multi),
);

const allDead = instruction(0x1000, [
  definition("r2", constant(1)),
  definition("r3", constant(2)),
]);
assert(
  "removes a multi-effect instruction only when all results are dead",
  eliminate([allDead]).length === 0,
);

for (
  const [name, effect] of [
    [
      "memory store",
      new AssignExpression(
        new MemoryExpression(new IRMemoryRef(new IRRegister("r4", 64), 0)),
        constant(9),
      ),
    ],
    [
      "unknown effect",
      new UnknownEffectExpression("opaque operation", ["custom"]),
    ],
    [
      "conditional effect",
      new ConditionalEffectExpression(reg("r4"), [
        definition("r2", constant(7)),
      ]),
    ],
  ] as const
) {
  const mixed = instruction(0x1000, [effect, definition("r3", constant(2))]);
  assert(
    `keeps earlier ${name} before a dead trailing assignment`,
    eliminate([mixed]).includes(mixed),
  );
}

const pointer = instruction(0x1000, [definition("r4", constant(0x1000))]);
const nestedStore = instruction(0x1004, [
  definition(
    "r2",
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(new IRRegister("r4", 64), 0)),
      constant(9),
    ),
  ),
]);
const nestedStatements = eliminate([pointer, nestedStore]);
assert(
  "preserves nested store effects and their address definitions",
  nestedStatements.includes(pointer) && nestedStatements.includes(nestedStore),
);

const allocation = instruction(0x1000, [
  definition("r2", new OpaqueValueExpression("new-instance", "Widget")),
]);
assert(
  "retains opaque producers whose side effects are unproved",
  eliminate([allocation]).includes(allocation),
);

const flagSetter = instruction(0x1000, [definition("r2", constant(1))]);
flagSetter.setsFlags = true;
assert(
  "preserves implicit condition-flag effects",
  eliminate([flagSetter]).includes(flagSetter),
);
const partialLift = instruction(0x1000, [definition("r2", constant(1))]);
partialLift.unlifted = ["custom"];
assert(
  "retains partially lifted instructions",
  eliminate([partialLift]).includes(partialLift),
);

const arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "R0", reg: "rax" },
    { role_str: "A0", reg: "rdi" },
    { role_str: "F0", reg: "xmm0" },
  ],
  reg_info: [
    { name: "rax", size: 64, offset: 0, type_str: "gpr" },
    { name: "eax", size: 32, offset: 0, type_str: "gpr" },
    { name: "ax", size: 16, offset: 0, type_str: "gpr" },
    { name: "al", size: 8, offset: 0, type_str: "gpr" },
    { name: "ah", size: 8, offset: 8, type_str: "gpr" },
    { name: "rdi", size: 64, offset: 64, type_str: "gpr" },
    { name: "r9", size: 64, offset: 128, type_str: "gpr" },
    { name: "xmm0", size: 128, offset: 0, type_str: "fpu" },
  ],
});
for (const [defined, used] of [["eax", "rax"], ["rax", "ah"], ["ah", "rax"]]) {
  const source = instruction(0x1000, [definition(defined, constant(7))]);
  const ret = new IRInstruction(0x1004, 0x1008, IROpcode.Ret, [], reg(used));
  assert(
    `overlapping ${used} reads retain ${defined} definitions`,
    eliminate([source, ret], arch).includes(source),
  );
}
const narrowReturn = instruction(0x1000, [definition("eax", constant(7))]);
assert(
  "implicit ABI returns keep definitions under width aliases",
  eliminate(
    [narrowReturn, new IRInstruction(0x1004, 0x1008, IROpcode.Ret)],
    arch,
  ).includes(narrowReturn),
);
const customReturn = instruction(0x1000, [definition("result", constant(7))]);
assert(
  "function-specific return storage is an implicit use",
  eliminate(
    [customReturn, new IRInstruction(0x1004, 0x1008, IROpcode.Ret)],
    arch,
    "result",
  ).includes(customReturn),
);
const floatingReturn = instruction(0x1000, [definition("xmm0", constant(7))]);
assert(
  "floating ABI return storage remains live",
  eliminate(
    [floatingReturn, new IRInstruction(0x1004, 0x1008, IROpcode.Ret)],
    arch,
    undefined,
    new TypeInfo("double", 64),
  ).includes(floatingReturn),
);
const unknownFloatingReturn = instruction(0x1000, [
  definition("xmm0", constant(7)),
]);
assert(
  "unknown return types keep possible floating ABI results",
  eliminate([
    unknownFloatingReturn,
    new IRInstruction(0x1004, 0x1008, IROpcode.Ret),
  ], arch).includes(unknownFloatingReturn),
);

const vmArch = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "v0", size: 32, offset: 0 }],
});
const vmFn = new IRFunction("dalvik_return", 0x1000);
vmFn.callsPreserveRegisters = true;
const vmDefinition = instruction(0x1000, [definition("v0", constant(7))]);
const vmBlock = vmFn.createBlock(0x1000);
vmBlock.instructions.push(
  vmDefinition,
  new IRInstruction(0x1004, 0x1008, IROpcode.Ret, [new IRRegister("v0", 32)]),
);
new DeadCodeElimPass(vmArch).apply(vmFn);
assert(
  "explicit Dalvik return operands keep their definitions",
  vmBlock.instructions.includes(vmDefinition),
);

const argument = instruction(0x1000, [definition("rdi", constant(7))]);
const unrelated = instruction(0x1004, [definition("r9", constant(9))]);
const call = new IRInstruction(0x1008, 0x100c, IROpcode.Call);
const callStatements = eliminate([argument, unrelated, call], arch);
assert(
  "calls preserve possible custom inputs beyond default ABI argument roles",
  callStatements.includes(argument) && callStatements.includes(unrelated) &&
    callStatements.includes(call),
);
const unknownArgument = instruction(0x1000, [definition("r9", constant(9))]);
assert(
  "unknown call conventions conservatively preserve possible arguments",
  eliminate([unknownArgument, call]).includes(unknownArgument),
);
const indirectTarget = instruction(0x1000, [
  definition("r9", constant(0x1000)),
]);
const indirectCall = new IRInstruction(0x1004, 0x1008, IROpcode.Call, [
  new IRRegister("r9", 64),
]);
assert(
  "indirect call operands keep function-pointer definitions",
  eliminate([indirectTarget, indirectCall], arch).includes(indirectTarget),
);

const memoryBase = instruction(0x1000, [definition("rdi", constant(0x1000))]);
const load = instruction(0x1004, [
  definition(
    "rax",
    new MemoryExpression(
      new IRMemoryRef(
        new IRRegister("rdi", 64),
        8,
        new IRRegister("r9", 64),
        4,
      ),
    ),
  ),
]);
const memoryIndex = instruction(0x1000, [definition("r9", constant(2))]);
const loadedReturn = new IRInstruction(
  0x1008,
  0x100c,
  IROpcode.Ret,
  [],
  reg("rax"),
);
const memoryStatements = eliminate([
  memoryBase,
  memoryIndex,
  load,
  loadedReturn,
], arch);
assert(
  "live loads retain both memory-address register inputs",
  memoryStatements.includes(memoryBase) &&
    memoryStatements.includes(memoryIndex) && memoryStatements.includes(load),
);

{
  const value = instruction(0x1000, [definition("x0", constant(11))]);
  const ret = new IRInstruction(
    0x1008,
    0x100c,
    IROpcode.Ret,
    [],
    definition("pc", reg("lr")),
  );
  assert(
    "modeled native return PC effect retains implicit ABI result",
    eliminate(
      [value, ret],
      ArchModel.fromRegisterProfile(),
      "x0",
      TypeInfo.integer(64),
    ).includes(value),
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "word", size: 32, offset: 0, type_str: "gpr" },
      { name: "upper", size: 8, offset: 16, type_str: "gpr", parent: "word" },
    ],
  });
  assert(
    "overwriting a slice does not make the entire word available",
    arch.registerWriteCovers("word", "upper") &&
      !arch.registerWriteCovers("upper", "word") &&
      !arch.registerWriteDefines("word", "upper"),
  );
  const value = instruction(0x4000, [definition("word", constant(1))]);
  const read = new IRInstruction(
    0x4004,
    0x4008,
    IROpcode.Ret,
    [],
    reg("upper", 8),
  );
  assert(
    "DCE uses the same overlap rule for shifted reads",
    eliminate([value, read], arch).includes(value),
  );
}

{
  const producer = instruction(4, [definition("r8", constant(1))]);
  const consumer = instruction(8, [definition("r9", constant(0))]);
  consumer.flagResult = new ConversionExpression(
    "extend",
    constant(1),
    reg("r8"),
  );
  assert(
    "implicit flag inputs keep conversion widths live",
    eliminate([producer, consumer]).length === 2,
  );
  const reads: string[] = [];
  someRegisterRead(
    definition(
      "r2",
      new MemoryExpression(
        new IRMemoryRef(reg("r3").register, 0, reg("r4").register),
      ),
    ),
    (r) => {
      reads.push(r.name);
      return false;
    },
  );
  assert("only the address registers are inputs", reads.join() === "r3,r4");
  assert(
    "nested unknowns block propagation",
    expressionHasStateBarrier(
      definition("r1", new UnknownEffectExpression("unsupported")),
    ),
  );
}

{
  const chain = Array.from(
    { length: 2048 },
    (_, i) =>
      instruction(i * 4, [
        definition("tmp" + i, i ? reg("tmp" + (i - 1)) : constant(1)),
      ]),
  );
  assert("the whole dead chain disappears", eliminate(chain).length === 0);
  const ret = new IRInstruction(
    0x3000,
    0x3004,
    IROpcode.Ret,
    [],
    reg("tmp2047"),
  );
  assert(
    "one live end keeps every input without recursion",
    eliminate([...chain, ret]).length === chain.length + 1,
  );
  const cycle = [
    instruction(4, [definition("a", reg("b"))]),
    instruction(8, [definition("b", reg("a"))]),
  ];
  assert(
    "an unobserved dependency cycle has no roots",
    eliminate(cycle).length === 0,
  );
}
{
  const fn = new IRFunction("join", 0);
  const a = fn.createBlock(0), b = fn.createBlock(8), join = fn.createBlock(16);
  a.addSuccessor(b);
  a.addSuccessor(join);
  b.addSuccessor(join);
  a.addInstruction(instruction(0, [definition("r9", constant(1))]));
  a.addInstruction(instruction(4, [definition("rax", reg("r9"))]));
  b.addInstruction(instruction(8, [definition("eax", constant(2))]));
  b.addInstruction(instruction(12, [definition("tmp", reg("rdi"))]));
  join.addInstruction(
    new IRInstruction(16, 20, IROpcode.Ret, [], reg("ah", 8)),
  );
  new DeadCodeElimPass(arch).apply(fn);
  assert(
    "an overlapping return roots both possible producers and their dependencies",
    a.instructions.length === 2 && b.instructions.length === 1 &&
      b.instructions[0].addr === 8,
  );
}
{
  const div = instruction(8, [
    definition("tmp", new BinaryOpExpression("/", constant(1), reg("r9"))),
  ]);
  assert(
    "an unused load can still fault",
    eliminate([memoryBase, memoryIndex, load], arch).length === 3,
  );
  assert(
    "a possible trap retains the divisor",
    eliminate([unrelated, div], arch).length === 2,
  );
  const hidden = instruction(8, [definition("tmp", constant(1))]);
  hidden.branchPredicate = new IRRegister("r9", 1);
  assert(
    "a delayed predicate retains its input",
    eliminate([unrelated, hidden], arch).length === 2,
  );
}

const implicitInput = instruction(4, [definition("r3", constant(1))]);
const indirect = instruction(8, [definition("r2", constant(2))]);
indirect.registerReads = ["r3"];
indirect.registerWrites = ["r2"];
assert(
  "a live instruction keeps its implicit inputs",
  eliminate([implicitInput, indirect, explicitReturn]).includes(implicitInput),
);
assert(
  "a dead chain with implicit reads is still removable",
  eliminate([implicitInput, indirect]).length === 0,
);
indirect.registerWrites = ["r2", "r4"];
assert(
  "a separate implicit output prevents deleting an effect",
  eliminate([implicitInput, indirect]).length === 2,
);

{
  const zero = instruction(4, [definition("wide", constant(0))]);
  zero.opType = "xor";
  zero.registerReads = ["low", "guard"];
  zero.operands = [reg("low").register, reg("low").register];
  const reads = new Set<string>();
  collectRegisterReads(zero, reads);
  assert(
    "a proven zero cancels the data dependency but not the predicate",
    !reads.has("low") && reads.has("guard"),
  );
  zero.operands[1] = reg("other").register;
  collectRegisterReads(zero, reads);
  assert(
    "different operands keep their decoder dependencies",
    reads.has("low"),
  );
}
