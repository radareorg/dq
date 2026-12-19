import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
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
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { MemoryLiftingPass } from "../src/passes/MemoryLiftingPass.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "SP", reg: "rsp" }, { role_str: "BP", reg: "rbp" }],
  reg_info: [
    ...["rsp", "rbp", "rcx", "rax", "rdx", "r10"].flatMap((name, index) => [
      { name, size: 64, offset: index * 64, type_str: "gpr" },
      {
        name: name === "r10" ? "r10d" : `e${name.slice(1)}`,
        size: 32,
        offset: index * 64,
        type_str: "gpr",
      },
    ]),
    { name: "ch", size: 8, offset: 136, type_str: "gpr" },
    { name: "d0", size: 64, offset: 0, type_str: "fpu" },
    { name: "unknown_bank", size: 64, offset: 448 },
  ],
});
const reg = (name: string) =>
  new RegisterExpression(new IRRegister(name, arch.registerBitWidth(name)));
const constant = (value: number | bigint, size = 64) =>
  new ConstantExpression(new IRConstant(value, size));
const memory = (offset = 0, size = 64, base = "rsp") =>
  new MemoryExpression(
    new IRMemoryRef(reg(base).register, offset, undefined, 1, size),
  );
const assign = (addr: number, dst: IRExpression, src: IRExpression) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
function lift(insts: IRInstruction[]): void {
  const fn = new IRFunction("memory_values", 0x1000);
  fn.createBlock(0x1000).instructions.push(...insts);
  new MemoryLiftingPass(arch).apply(fn);
}
const src = (inst: IRInstruction) => (inst.expr as AssignExpression).src;

{
  const first = assign(0x1008, reg("rax"), memory(-8));
  const second = assign(0x100c, reg("rdx"), memory(0));
  lift([
    assign(0x1000, memory(-8), constant(7)),
    assign(0x1004, memory(0), constant(9)),
    first,
    second,
  ]);
  const a = src(first), b = src(second);
  assert(
    "adjacent words both survive until their loads",
    a instanceof ConstantExpression && a.constant.value === 7 &&
      b instanceof ConstantExpression && b.constant.value === 9,
  );
}

for (const change of ["address width", "frozen base", "temporary base"]) {
  const target = memory();
  if (change === "address width") {
    target.memref.address = { bits: 32, unit: "bytes" };
  }
  if (change === "frozen base") target.memref.base!.readAt = 123;
  if (change === "temporary base") target.memref.base!.temporary = true;
  const load = assign(0x1004, reg("rax"), target);
  lift([assign(0x1000, memory(), constant(7)), load]);
  assert(
    `a different ${change} cannot reuse a stack value`,
    src(load) === target,
  );
}

const staleLoad = assign(0x1008, reg("rax"), memory());
lift([
  assign(0x1000, memory(), reg("rcx")),
  assign(0x1004, reg("rcx"), constant(9)),
  staleLoad,
]);
assert(
  "stored register values are not re-read after their register changes",
  src(staleLoad) instanceof MemoryExpression,
);

const floatingRegister = reg("d0");
floatingRegister.register.typeInfo = new TypeInfo("double", 64);
const integerFromFloating = assign(0x1004, reg("rax"), memory());
lift([assign(0x1000, memory(), floatingRegister), integerFromFloating]);
assert(
  "floating register stores retain the memory bitcast into integer registers",
  src(integerFromFloating) instanceof MemoryExpression,
);
const floatingDestination = reg("d0");
floatingDestination.register.typeInfo = new TypeInfo("double", 64);
const floatingFromBits = assign(0x1004, floatingDestination, memory());
lift([
  assign(0x1000, memory(), constant(0x3ff0000000000000n)),
  floatingFromBits,
]);
assert(
  "integer bit stores retain the memory bitcast into floating registers",
  src(floatingFromBits) instanceof MemoryExpression,
);
const integralFloat = constant(2);
integralFloat.constant.typeInfo = new TypeInfo("double", 64);
const integralFloatLoad = assign(0x1004, reg("rax"), memory());
lift([assign(0x1000, memory(), integralFloat), integralFloatLoad]);
assert(
  "integral-valued floating literals are not treated as integer bit patterns",
  src(integralFloatLoad) instanceof MemoryExpression,
);

const semanticSource = reg("rcx");
semanticSource.register.typeInfo = new TypeInfo("double", 64);
const semanticSourceLoad = assign(0x1004, reg("rax"), memory());
lift([assign(0x1000, memory(), semanticSource), semanticSourceLoad]);
assert(
  "floating semantic types prevent GPR source forwarding",
  src(semanticSourceLoad) instanceof MemoryExpression,
);
const semanticDestination = reg("rax");
semanticDestination.register.typeInfo = new TypeInfo("double", 64);
const semanticDestinationLoad = assign(0x1004, semanticDestination, memory());
lift([assign(0x1000, memory(), constant(7)), semanticDestinationLoad]);
assert(
  "floating semantic types prevent GPR destination forwarding",
  src(semanticDestinationLoad) instanceof MemoryExpression,
);
for (const typedSide of ["store", "load"] as const) {
  const stored = memory();
  const loaded = memory();
  (typedSide === "store" ? stored : loaded).memref.typeInfo = new TypeInfo(
    "double",
    64,
  );
  const load = assign(0x1004, reg("rax"), loaded);
  lift([assign(0x1000, stored, constant(7)), load]);
  assert(
    `floating ${typedSide} memory types keep their bitcast boundary`,
    src(load) instanceof MemoryExpression,
  );
}
for (const unknownSide of ["source", "destination"] as const) {
  const load = assign(
    0x1004,
    reg(unknownSide === "destination" ? "unknown_bank" : "rax"),
    memory(),
  );
  lift([
    assign(
      0x1000,
      memory(),
      reg(unknownSide === "source" ? "unknown_bank" : "rcx"),
    ),
    load,
  ]);
  assert(
    `unknown ${unknownSide} banks do not prove a value-copy representation`,
    src(load) instanceof MemoryExpression,
  );
}
const typedInteger = constant(7);
typedInteger.constant.typeInfo = TypeInfo.integer(64);
const typedIntegerDestination = reg("rax");
typedIntegerDestination.register.typeInfo = TypeInfo.integer(64, false);
const typedIntegerLoad = assign(0x1004, typedIntegerDestination, memory());
lift([assign(0x1000, memory(), typedInteger), typedIntegerLoad]);
assert(
  "matching explicit integer types still permit safe forwarding",
  src(typedIntegerLoad) instanceof ConstantExpression &&
    (src(typedIntegerLoad) as ConstantExpression).constant.value === 7,
);

for (const name of ["ecx", "ch"]) {
  const load = assign(0x1008, reg("rax"), memory());
  lift([
    assign(0x1000, memory(), reg("rcx")),
    assign(0x1004, reg(name), constant(9)),
    load,
  ]);
  assert(
    `overlapping ${name} writes invalidate saved source expressions`,
    src(load) instanceof MemoryExpression,
  );
}
for (const name of ["rsp", "esp"]) {
  const load = assign(0x1008, reg("rax"), memory());
  lift([
    assign(0x1000, memory(), constant(7)),
    assign(0x1004, reg(name), constant(9)),
    load,
  ]);
  assert(
    `stack-base ${name} writes invalidate old slot addresses`,
    src(load) instanceof MemoryExpression,
  );
}

const constantLoad = assign(0x1004, reg("rax"), memory());
lift([assign(0x1000, memory(), constant(0x123456789abcdefn)), constantLoad]);
assert(
  "same-width 64-bit constants forward without losing precision",
  src(constantLoad) instanceof ConstantExpression &&
    (src(constantLoad) as ConstantExpression).constant.value ===
      0x123456789abcdefn,
);
const sourceRegister = reg("rcx");
sourceRegister.register.entry = true;
sourceRegister.register.readAt = 0x800;
const registerLoad = assign(0x1004, reg("rax"), memory());
lift([assign(0x1000, memory(), sourceRegister), registerLoad]);
const loadedRegister = src(registerLoad);
assert(
  "full-width register spills forward a copied read with provenance",
  loadedRegister instanceof RegisterExpression &&
    loadedRegister.register.name === "rcx" &&
    loadedRegister.register !== sourceRegister.register &&
    loadedRegister.register.entry === true &&
    loadedRegister.register.readAt === 0x800,
);
const independentLoad = assign(0x1008, reg("rax"), memory());
lift([
  assign(0x1000, memory(), constant(7)),
  assign(0x1004, reg("rcx"), constant(9)),
  independentLoad,
]);
assert(
  "unrelated register writes preserve proven constant slots",
  src(independentLoad) instanceof ConstantExpression &&
    (src(independentLoad) as ConstantExpression).constant.value === 7,
);

const status = memory(0, 32, "r10");
status.memref.hardwareRegister = {
  name: "STATUS",
  address: 0,
  bits: 32,
  fields: [],
};
for (
  const [name, barrier] of [
    ["device read", assign(0x1004, reg("rcx"), status)],
    ["call", new IRInstruction(0x1004, 0x1008, IROpcode.Call)],
    [
      "unknown effect",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Assign,
        [],
        new UnknownEffectExpression("custom effect"),
      ),
    ],
    [
      "conditional effect",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Assign,
        [],
        new ConditionalEffectExpression(constant(1), [
          new AssignExpression(reg("rcx"), constant(1)),
        ]),
      ),
    ],
    ["jump", new IRInstruction(0x1004, 0x1008, IROpcode.Jmp)],
    [
      "conditional move",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Cmov,
        [],
        new AssignExpression(memory(), constant(9)),
      ),
    ],
    [
      "opaque producer",
      assign(
        0x1004,
        reg("rcx"),
        new OpaqueValueExpression("native-operation", "unknown memory effects"),
      ),
    ],
  ] as const
) {
  const load = assign(0x1008, reg("rax"), memory());
  lift([assign(0x1000, memory(), constant(7)), barrier, load]);
  assert(
    `${name} prevents forwarding across an unproved memory clobber`,
    src(load) instanceof MemoryExpression,
  );
}
const partiallyLifted = assign(0x1004, reg("rcx"), constant(9));
partiallyLifted.unlifted = ["custom"];
const partialLoad = assign(0x1008, reg("rax"), memory());
lift([assign(0x1000, memory(), constant(7)), partiallyLifted, partialLoad]);
assert(
  "partially lifted instructions invalidate memory facts",
  src(partialLoad) instanceof MemoryExpression,
);

for (
  const [name, otherStore] of [
    ["overlapping store", memory(4, 32)],
    ["unknown-pointer store", memory(0, 64, "r10")],
    [
      "indexed store",
      new MemoryExpression(
        new IRMemoryRef(reg("rsp").register, 0, reg("rcx").register, 4, 64),
      ),
    ],
    [
      "unknown-width store",
      new MemoryExpression(new IRMemoryRef(reg("rsp").register, 0)),
    ],
  ] as const
) {
  const load = assign(0x1008, reg("rax"), memory());
  lift([
    assign(0x1000, memory(), constant(7)),
    assign(0x1004, otherStore, constant(9)),
    load,
  ]);
  assert(
    `${name} invalidates earlier potentially aliasing slots`,
    src(load) instanceof MemoryExpression,
  );
}
const bareStore = new IRMemoryRef(reg("r10").register, 0, undefined, 1, 64);
const afterBareStore = assign(0x1008, reg("rax"), memory());
lift([
  assign(0x1000, memory(), constant(7)),
  assign(0x1004, bareStore, constant(9)),
  afterBareStore,
]);
assert(
  "bare memory-reference stores are aliasing barriers",
  src(afterBareStore) instanceof MemoryExpression,
);

const indexedLoad = assign(
  0x1004,
  reg("rax"),
  new MemoryExpression(
    new IRMemoryRef(reg("rsp").register, 0, reg("rcx").register, 4, 64),
  ),
);
lift([assign(0x1000, memory(), constant(7)), indexedLoad]);
assert(
  "indexed loads cannot reuse an unindexed slot fact",
  src(indexedLoad) instanceof MemoryExpression,
);
const narrowLoad = assign(0x1004, reg("eax"), memory(0, 32));
lift([assign(0x1000, memory(), constant(7)), narrowLoad]);
assert(
  "different access widths never share a slot fact",
  src(narrowLoad) instanceof MemoryExpression,
);
const wideDestination = assign(0x1004, reg("rax"), memory(0, 32));
lift([assign(0x1000, memory(0, 32), constant(-1)), wideDestination]);
assert(
  "unproved widening loads retain their original memory semantics",
  src(wideDestination) instanceof MemoryExpression,
);
const registerTruncation = assign(0x1004, reg("eax"), memory(0, 32));
lift([assign(0x1000, memory(0, 32), reg("rcx")), registerTruncation]);
assert(
  "register spill forwarding requires a matching source width",
  src(registerTruncation) instanceof MemoryExpression,
);

for (const [value, expected] of [[0x100000001, 1], [-1, 0xffffffff]] as const) {
  const load = assign(0x1004, reg("eax"), memory(0, 32));
  lift([assign(0x1000, memory(0, 32), constant(value)), load]);
  assert(
    `constant stores preserve 32-bit truncation of ${value}`,
    src(load) instanceof ConstantExpression &&
      (src(load) as ConstantExpression).constant.value === expected &&
      (src(load) as ConstantExpression).constant.size === 32,
  );
}
const byteUnitStore = new MemoryExpression(
  new IRMemoryRef(reg("rsp").register, 0, undefined, 1, 8, undefined, "bytes"),
);
const unitLoad = assign(0x1004, reg("rax"), memory(0, 64));
lift([assign(0x1000, byteUnitStore, constant(7)), unitLoad]);
assert(
  "equivalent bit and byte access widths share an exact fact",
  src(unitLoad) instanceof ConstantExpression &&
    (src(unitLoad) as ConstantExpression).constant.value === 7,
);

for (
  const value of [
    new MemoryExpression(
      new IRMemoryRef(reg("rcx").register, 0, undefined, 1, 64),
    ),
    new BinaryOpExpression(BinaryOperator.Add, reg("rcx"), constant(1)),
    new OpaqueValueExpression("new-instance", "Widget"),
    constant(1.5),
    constant(Number.MAX_SAFE_INTEGER + 1),
  ]
) {
  const load = assign(0x1004, reg("rax"), memory());
  lift([assign(0x1000, memory(), value), load]);
  assert(
    `unproved stored values are not re-evaluated (${value})`,
    src(load) instanceof MemoryExpression,
  );
}

const earlyLoad = new AssignExpression(reg("rax"), memory());
const laterDefinition = new AssignExpression(reg("rdx"), constant(9));
const multiLoad = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [],
  laterDefinition,
);
multiLoad.exprs = [earlyLoad, laterDefinition];
lift([assign(0x1000, memory(), constant(7)), multiLoad]);
assert(
  "earlier multi-instruction loads are lifted in effect order",
  earlyLoad.src instanceof ConstantExpression &&
    earlyLoad.src.constant.value === 7 && multiLoad.expr === multiLoad.exprs[1],
);
const afterPostIndex = assign(0x1008, reg("rax"), memory());
const updateBase = new AssignExpression(
  reg("rsp"),
  new BinaryOpExpression(BinaryOperator.Add, reg("rsp"), constant(8)),
);
const postIndex = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [],
  updateBase,
);
postIndex.exprs = [new AssignExpression(memory(), constant(7)), updateBase];
lift([postIndex, afterPostIndex]);
assert(
  "later base-update effects invalidate earlier stores",
  src(afterPostIndex) instanceof MemoryExpression,
);
const afterSourceEffect = assign(0x1008, reg("rax"), memory());
const updateSource = new AssignExpression(reg("rcx"), constant(9));
const sourceEffects = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [],
  updateSource,
);
sourceEffects.exprs = [
  new AssignExpression(memory(), reg("rcx")),
  updateSource,
];
lift([sourceEffects, afterSourceEffect]);
assert(
  "later source-write effects invalidate earlier stored reads",
  src(afterSourceEffect) instanceof MemoryExpression,
);
const afterUnknownEffect = assign(0x1008, reg("rax"), memory());
const unknownEffects = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [],
  new UnknownEffectExpression("custom"),
);
unknownEffects.exprs = [
  new AssignExpression(memory(), constant(7)),
  unknownEffects.expr!,
];
lift([unknownEffects, afterUnknownEffect]);
assert(
  "later unknown effects invalidate earlier stores",
  src(afterUnknownEffect) instanceof MemoryExpression,
);

const isolatedFn = new IRFunction("isolated_blocks", 0x1000);
isolatedFn.createBlock(0x1000).instructions.push(
  assign(0x1000, memory(), constant(7)),
);
const separateLoad = assign(0x2000, reg("rax"), memory());
isolatedFn.createBlock(0x2000).instructions.push(separateLoad);
new MemoryLiftingPass(arch).apply(isolatedFn);
assert(
  "memory facts do not leak between basic blocks",
  src(separateLoad) instanceof MemoryExpression,
);
for (const kind of ["dalvik", "hermes"] as const) {
  const fn = new IRFunction("vm_memory", 0x1000);
  if (kind === "dalvik") fn.callsPreserveRegisters = true;
  else fn.javascriptVm = "hermes";
  const load = assign(0x1004, reg("eax"), memory(0, 32));
  fn.createBlock(0x1000).instructions.push(
    assign(0x1000, memory(0, 32), constant(0x123456789abcdefn)),
    load,
  );
  new MemoryLiftingPass(arch).apply(fn);
  assert(
    `${kind} semantic values are preserved without native memory coercion`,
    src(load) instanceof MemoryExpression,
  );
}
