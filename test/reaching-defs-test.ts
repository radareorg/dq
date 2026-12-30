import { expandZeroExtendingMove } from "../src/semantics/X86RegisterMove.ts";
import { markPrivateFrame } from "../src/passes/PrivateFrame.ts";
import { MemoryLiftingPass } from "../src/passes/MemoryLiftingPass.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
// Reaching definitions preserve values from the program point where a copy
// was made, even when the copied register is overwritten later.

import {
  ReachingDefsPass,
  type Snapshot,
} from "../src/passes/ReachingDefsPass.ts";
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
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  snapshotBefore,
  snapshotWords,
} from "../src/passes/DefinitionState.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string): RegisterExpression {
  return new RegisterExpression(new IRRegister(name, 64));
}

function add(name: string, value: number): BinaryOpExpression {
  return new BinaryOpExpression(
    BinaryOperator.Add,
    reg(name),
    new ConstantExpression(new IRConstant(value, 64)),
  );
}

function assign(
  addr: number,
  dst: string,
  src: RegisterExpression | BinaryOpExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), src),
  );
}

{
  const fn = new IRFunction("same_pc", 0x80);
  const first = assign(0x80, "x0", reg("x1")),
    second = assign(0x80, "x0", reg("x2"));
  const call = new IRInstruction(0x80, 0x84, IROpcode.Call);
  fn.createBlock(0x80).instructions.push(first, second, call);
  const states = new ReachingDefsPass().analyze(fn);
  assert(
    "address lookup retains the transfer after packet setup",
    states.get(0x80) === snapshotBefore(states, call) &&
      !snapshotBefore(states, first)?.regs.get("x0"),
  );
  const replacement = new IRInstruction(0x80, 0x84, IROpcode.Call);
  assert(
    "a replacement operation cannot inherit the original snapshot",
    snapshotBefore(states, replacement) === undefined &&
      snapshotBefore(new Map(states), replacement) === states.get(0x80),
  );
  assert(
    "same-address writes are ordered",
    snapshotBefore(states, second)?.regs.get("x0")?.toString() === "x1" &&
      snapshotBefore(states, call)?.regs.get("x0")?.toString() === "x2",
  );
}

const fn = new IRFunction("tail_call_shuffle", 0x1000, TypeInfo.integer(32));
const block = fn.createBlock(0x1000);
block.instructions.push(
  assign(0x1000, "x8", reg("x0")),
  assign(0x1004, "x0", add("x1", 104)),
  assign(0x1008, "x1", add("x8", 104)),
  new IRInstruction(0x100c, 0x1010, IROpcode.Call),
);
block.endAddr = 0x1010;

const atCall = new ReachingDefsPass().analyze(fn).get(0x100c)!;
assert(
  "first shuffled argument keeps the original x1 value",
  atCall.regs.get("x0")?.toString() === "(x1 + 104)",
);
assert(
  "second shuffled argument uses the saved original x0 value",
  atCall.regs.get("x1")?.toString() === "(x0 + 104)",
);

{
  const fn = new IRFunction("snapshot_independence", 0x1100);
  const block = fn.createBlock(0x1100);
  block.instructions.push(
    assign(0x1100, "x0", reg("x1")),
    new IRInstruction(0x1104, 0x1108, IROpcode.Nop),
    new IRInstruction(0x1108, 0x110c, IROpcode.Nop),
  );
  const snapshots = new ReachingDefsPass().analyze(fn);
  const first = snapshots.get(0x1104)!;
  const second = snapshots.get(0x1108)!;
  first.regs.clear();
  first.mem.set("sp:0", reg("x1"));
  assert(
    "editing one snapshot keeps adjacent snapshots independent",
    first.regs.size === 0 && second.regs.get("x0")?.toString() === "x1" &&
      second.mem.size === 0,
  );
}

const opaqueFn = new IRFunction("opaque_barrier", 0x2000);
const opaqueBlock = opaqueFn.createBlock(0x2000);
opaqueBlock.instructions.push(
  assign(0x2000, "x0", add("x1", 1)),
  new IRInstruction(
    0x2004,
    0x2008,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression(
      "unimplemented ESIL semantics",
      ["GOTO"],
    ),
  ),
  new IRInstruction(0x2008, 0x200c, IROpcode.Call),
);
const afterOpaque = new ReachingDefsPass().analyze(opaqueFn).get(0x2008)!;
assert(
  "unknown effect invalidates stale register definitions",
  afterOpaque.regs.get("x0") === null,
);

for (const conditional of [false, true]) {
  const fn = new IRFunction("opaque_unseen_register", 0x2100);
  const unknown = new UnknownEffectExpression("unmodeled state change", []);
  fn.addInstruction(
    new IRInstruction(
      0x2100,
      0x2104,
      IROpcode.Invalid,
      [],
      conditional
        ? new ConditionalEffectExpression(reg("x1"), [unknown], [])
        : unknown,
    ),
    0x2100,
  );
  const copied = assign(0x2104, "x0", reg("x19"));
  fn.addInstruction(copied, 0x2100);
  fn.addInstruction(new IRInstruction(0x2108, 0x210c, IROpcode.Call), 0x2100);
  const snapshots = new ReachingDefsPass().analyze(fn);
  const value = snapshots.get(0x2108)?.regs.get("x0");
  assert(
    `opaque effects invalidate unseen preserved registers (conditional=${conditional})`,
    value instanceof RegisterExpression && !value.register.entry &&
      value.register.readAt === 0x2104 &&
      !((copied.expr as AssignExpression).src as RegisterExpression).register
        .entry,
  );
}

const conditionalFn = new IRFunction("conditional_effect", 0x3000);
const conditionalBlock = conditionalFn.createBlock(0x3000);
conditionalBlock.instructions.push(
  assign(0x3000, "x0", add("x2", 1)),
  assign(0x3004, "x1", add("x3", 2)),
  new IRInstruction(
    0x3008,
    0x300c,
    IROpcode.CJmp,
    [],
    new ConditionalEffectExpression(
      reg("zf"),
      [
        new AssignExpression(
          reg("x0"),
          new ConstantExpression(new IRConstant(7, 64)),
        ),
      ],
    ),
  ),
  new IRInstruction(0x300c, 0x3010, IROpcode.Call),
);
const afterConditional = new ReachingDefsPass().analyze(conditionalFn).get(
  0x300c,
)!;
assert(
  "conditional effect kills the path-dependent destination",
  afterConditional.regs.get("x0") === null,
);
assert(
  "conditional effect preserves unrelated definitions",
  afterConditional.regs.get("x1")?.toString() === "(x3 + 2)",
);

const nativeArch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [
    ...["x0", "x1", "x2", "x3"].flatMap((name, index) => [
      { name, size: 64, offset: index * 64, type_str: "gpr" },
      { name: `w${index}`, size: 32, offset: index * 64, type_str: "gpr" },
    ]),
    ...[["rax", 64], ["eax", 32], ["ax", 16], ["al", 8]].map((
      [name, size],
    ) => ({ name, size, offset: 256, type_str: "gpr" })),
    { name: "ah", size: 8, offset: 264, type_str: "gpr", parent: "rax" },
  ],
});
const view = (name: string) =>
  new RegisterExpression(
    new IRRegister(name, nativeArch.registerBitWidth(name)),
  );
const constant = (value: number | bigint, size = 64) =>
  new ConstantExpression(new IRConstant(value, size));
const write = (addr: number, name: string, value: IRExpression) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(view(name), value),
  );
function snapshotAfter(insts: IRInstruction[], arch = nativeArch) {
  const fn = new IRFunction("register_views", 0x4000);
  fn.createBlock(0x4000).instructions.push(
    ...insts,
    new IRInstruction(0x5000, 0x5004, IROpcode.Call),
  );
  return new ReachingDefsPass(arch).analyze(fn).get(0x5000)!;
}

{
  const store = (
    addr: number,
    offset: number,
    width: number,
    conditional = false,
  ) => {
    const ref = new IRMemoryRef(
      new IRRegister("sp", 64),
      offset,
      undefined,
      1,
      width,
    );
    const effect = new AssignExpression(new MemoryExpression(ref), constant(7));
    return new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [],
      conditional
        ? new ConditionalEffectExpression(view("x0"), [effect], [])
        : effect,
    );
  };
  for (
    const mode of [
      "private",
      "missing allocation",
      "escape",
      "partial",
      "stack",
      "inferred",
      "outside",
    ]
  ) {
    const fn = new IRFunction("spills", 0x4000);
    const entry = fn.createBlock(fn.addr);
    const sp = reg("sp").register;
    const sub = new IRInstruction(fn.addr, fn.addr + 4, IROpcode.Sub);
    if (mode !== "missing allocation") {
      sub.expr = new AssignExpression(
        reg("sp"),
        new BinaryOpExpression(BinaryOperator.Sub, reg("sp"), constant(16)),
      );
    }
    sub.mnemonic = "sub";
    const offset = mode === "outside" ? 16 : 8;
    entry.instructions.push(sub, store(0x4004, offset, 64));
    if (mode === "escape") {
      entry.instructions.push(write(0x4008, "x0", add("sp", 8)));
    }
    if (mode === "partial") entry.instructions.push(store(0x4008, 12, 32));
    const call = new IRInstruction(0x400c, 0x4010, IROpcode.Call);
    call.callTargetAddr = 0x8000;
    call.mnemonic = "bl";
    call.callSummary = {
      address: 0x8000,
      name: "sink",
      attributes: functionAttributes(),
      variadic: false,
      doesNotReturn: false,
    };
    const load = write(
      0x4010,
      "x0",
      new MemoryExpression(new IRMemoryRef(sp, offset, undefined, 1, 64)),
    );
    entry.instructions.push(call, load);
    markPrivateFrame(
      entry,
      nativeArch,
      () => ({
        argc: 1,
        args: [{ cc: mode === "stack" ? "stack" : "x0" }],
        reflowExactSignature: mode !== "inferred",
      }),
    );
    const before = new ReachingDefsPass(nativeArch).analyze(fn).get(load.addr)!;
    assert(
      "call spill fact " + mode,
      !!before.mem.get("sp:" + offset) === (mode === "private"),
    );
    new MemoryLiftingPass(nativeArch).apply(fn);
    assert(
      "call spill forwarding " + mode,
      ((load.expr as AssignExpression).src instanceof ConstantExpression) ===
        (mode === "private"),
    );
  }
  for (const conditional of [true, false]) {
    const { mem } = snapshotAfter([
      store(0x4000, 0, 64),
      store(0x4004, 8, 64),
      store(0x4008, 6, 16, conditional),
    ]);
    assert(
      `partial writes invalidate only overlapping words (conditional=${conditional})`,
      !mem.get("sp:0") && mem.get("sp:8") instanceof ConstantExpression,
    );
  }
  const word = store(0x4000, 0, 64);
  const absolute = store(0x4000, 0, 64);
  const target = (absolute.expr as AssignExpression).dst as MemoryExpression;
  target.memref.address = { bits: 64, unit: "bytes", absolute: 0 };
  assert(
    "absolute zero cannot supply a stack argument",
    !snapshotWords(snapshotAfter([absolute]), () => true, 64).size,
  );
  const edited = store(0x4000, 16, 64);
  const beforeEdit = snapshotAfter([edited]);
  const destination = (edited.expr as AssignExpression).dst as MemoryExpression;
  destination.memref.offset = 24;
  destination.memref.size = 32;
  assert(
    "snapshot locations survive later edits to the instruction",
    snapshotWords(beforeEdit, (base) => base === "sp", 64).has(16),
  );
  const snapshot = snapshotAfter([word]);
  const words = (bits: number) =>
    snapshotWords(snapshot, (base) => base === "sp", bits);
  assert(
    "the typed view preserves store width",
    words(64).has(0) && !words(32).has(0),
  );
  const names = snapshot.mem;
  assert(
    "reading the legacy map retains widths",
    words(64).has(0) && !words(32).has(0),
  );
  names.delete("sp:0");
  assert("edits to a snapshot stay visible", !words(64).has(0));
  assert(
    "rewriting a base invalidates old offsets",
    !snapshotAfter([word, assign(0x4004, "sp", add("sp", 8))]).mem.get("sp:0"),
  );
  const conditional = store(0x4004, 4, 32);
  conditional.opcode = IROpcode.Cmov;
  assert(
    "a conditional move can overwrite part of a word",
    !snapshotAfter([word, conditional]).mem.get("sp:0"),
  );
}

const narrowedRead = snapshotAfter([
  write(0x4000, "x0", constant(0x100000000)),
  write(
    0x4004,
    "x1",
    new BinaryOpExpression(BinaryOperator.Add, view("w0"), constant(1)),
  ),
]);
assert(
  "wide reaching definition is truncated for a 32-bit read",
  narrowedRead.regs.get("x1")?.toString() === "(0 + 1)",
);

const narrowOperand = (narrowedRead.regs.get("x1") as BinaryOpExpression)
  .left as ConstantExpression;
assert(
  "narrow constant reads retain their view width",
  narrowOperand.constant.size === 32,
);

function assertValue(
  name: string,
  expr: IRExpression | null | undefined,
  expected: number | bigint,
  size = 64,
): void {
  assert(
    name,
    expr instanceof ConstantExpression && expr.constant.value === expected &&
      expr.constant.size === size,
  );
}
for (
  const value of [
    -1,
    -0x123456789abcdefn,
    0x123456789abcdefn,
    0xffffffffffffffffn,
  ]
) {
  const snapshot = snapshotAfter([
    write(0x4000, "x0", constant(value)),
    write(0x4004, "x1", view("w0")),
  ]);
  assertValue(
    `constant 32-bit read truncates ${value} exactly`,
    snapshot.regs.get("x1"),
    Number(BigInt.asUintN(32, BigInt(value))),
  );
}
for (const value of [-1, 0x100000007n]) {
  const snapshot = snapshotAfter([
    write(0x4000, "w0", constant(value)),
    write(0x4004, "x1", view("x0")),
  ]);
  assertValue(
    `32-bit writes zero-extend ${value} into the canonical value`,
    snapshot.regs.get("x0"),
    Number(BigInt.asUintN(32, BigInt(value))),
  );
  assertValue(
    "a full-width read sees the zero-extended result",
    snapshot.regs.get("x1"),
    Number(BigInt.asUintN(32, BigInt(value))),
  );
}
assertValue(
  "large full-width constants remain exact bigint values",
  snapshotAfter([write(0x4000, "x0", constant(0x123456789abcdefn))]).regs.get(
    "x0",
  ),
  0x123456789abcdefn,
);
assertValue(
  "same-width small negative constants keep their spelling",
  snapshotAfter([write(0x4000, "x0", constant(-1))]).regs.get("x0"),
  -1,
);

const symbolic = snapshotAfter([
  write(0x4000, "x0", view("x2")),
  write(0x4004, "x1", view("w0")),
  write(0x4008, "x0", constant(42)),
  write(0x400c, "x2", constant(7)),
]).regs.get("x1");
assert(
  "symbolic narrowing masks the frozen source value",
  symbolic instanceof BinaryOpExpression &&
    symbolic.op === BinaryOperator.And &&
    symbolic.left instanceof RegisterExpression &&
    symbolic.left.register.name === "x2" &&
    symbolic.left.register.entry === true &&
    symbolic.right instanceof ConstantExpression &&
    symbolic.right.constant.value === 0xffffffff,
);

const narrowWrite = snapshotAfter([
  write(0x4000, "w0", view("x2")),
  write(0x4004, "x1", view("x0")),
]).regs.get("x1");
assert(
  "symbolic 32-bit writes mask before full-width reads",
  narrowWrite instanceof BinaryOpExpression &&
    narrowWrite.op === BinaryOperator.And &&
    narrowWrite.right instanceof ConstantExpression &&
    narrowWrite.right.constant.value === 0xffffffff,
);

const signedParameter = view("w1");
signedParameter.register.typeInfo = TypeInfo.integer(32, true);
const narrowSourceCopy = snapshotAfter([
  write(0x4000, "w0", signedParameter),
  write(0x4004, "x3", view("x0")),
  write(0x4008, "w1", constant(-1)),
]).regs.get("x3");
assert(
  "narrow symbolic sources explicitly zero-extend into canonical facts",
  narrowSourceCopy instanceof BinaryOpExpression &&
    narrowSourceCopy.op === BinaryOperator.And &&
    narrowSourceCopy.left instanceof RegisterExpression &&
    narrowSourceCopy.left.register.name === "w1" &&
    narrowSourceCopy.left.register.entry === true &&
    narrowSourceCopy.left.register.typeInfo?.name === "int32_t" &&
    narrowSourceCopy.right instanceof ConstantExpression &&
    narrowSourceCopy.right.constant.value === 0xffffffff,
);

for (const name of ["al", "ax"]) {
  const snapshot = snapshotAfter([
    write(0x4000, "rax", constant(0x123456789abcdefn)),
    write(0x4004, name, constant(1)),
    write(0x4008, "x1", view("rax")),
  ]);
  const bits = nativeArch.registerBitWidth(name);
  const expected = (0x123456789abcdefn & ~((1n << BigInt(bits)) - 1n)) | 1n;
  assertValue(
    `${name} writes merge known untouched bits`,
    snapshot.regs.get("rax"),
    expected,
  );
  assertValue(
    `${name} merged value reaches a later copy`,
    snapshot.regs.get("x1"),
    expected,
  );
}
const x86ZeroExtend = snapshotAfter([
  write(0x4000, "rax", constant(0xffffffffffffffffn)),
  write(0x4004, "eax", constant(-1)),
  write(0x4008, "x1", view("rax")),
]);
assertValue(
  "x86 32-bit writes zero-extend to their 64-bit parent",
  x86ZeroExtend.regs.get("x1"),
  0xffffffff,
);

const highByte = snapshotAfter([
  write(0x4000, "rax", constant(0x1122)),
  write(0x4004, "x1", view("ah")),
]).regs.get("x1");
function maskedByteRead(
  expr: IRExpression | null | undefined,
  name: string,
  at: number,
): boolean {
  return expr instanceof BinaryOpExpression && expr.op === BinaryOperator.And &&
    expr.left instanceof RegisterExpression &&
    expr.left.register.name === name &&
    expr.left.register.size === 8 && expr.left.register.readAt === at &&
    expr.right instanceof ConstantExpression &&
    expr.right.constant.value === 255;
}
assert(
  "unproven high-byte views are retained instead of projecting low bits",
  maskedByteRead(highByte, "ah", 0x4004),
);
const highByteBase = snapshotAfter([
  write(0x4000, "rax", view("al")),
  write(
    0x4004,
    "x1",
    new MemoryExpression(
      new IRMemoryRef(view("ah").register, 0, view("ah").register, 1),
    ),
  ),
]).regs.get("x1") as MemoryExpression;
assert(
  "equal-width memory views cannot confuse low and high byte aliases",
  highByteBase.memref.base?.name === "ah" &&
    highByteBase.memref.base.readAt === 0x4004 &&
    highByteBase.memref.index?.name === "ah" &&
    highByteBase.memref.index.readAt === 0x4004,
);

const narrowedString = constant(0x100000001);
narrowedString.constant.resolvedString = "wrong after truncation";
narrowedString.constant.typeInfo = TypeInfo.pointer(TypeInfo.integer(8));
const changedString = snapshotAfter([
  write(0x4000, "x0", narrowedString),
  write(0x4004, "x1", view("w0")),
]).regs.get("x1") as ConstantExpression;
assert(
  "truncating an address drops stale string and type metadata",
  changedString.constant.value === 1 &&
    changedString.constant.resolvedString === undefined &&
    changedString.constant.typeInfo === undefined,
);
const unchangedString = constant(0x100000);
unchangedString.constant.resolvedString = "unchanged";
unchangedString.constant.typeInfo = TypeInfo.pointer(TypeInfo.integer(8));
const preservedString = snapshotAfter([
  write(0x4000, "x0", unchangedString),
  write(0x4004, "x1", view("w0")),
]).regs.get("x1") as ConstantExpression;
assert(
  "unchanged address values preserve their string and type metadata",
  preservedString.constant.resolvedString === "unchanged" &&
    preservedString.constant.typeInfo === unchangedString.constant.typeInfo,
);

const memoryWithNarrowViews = snapshotAfter([
  write(0x4000, "x0", view("x2")),
  write(
    0x4004,
    "x1",
    new MemoryExpression(
      new IRMemoryRef(view("w0").register, 8, view("w0").register, 4),
    ),
  ),
]).regs.get("x1") as MemoryExpression;
assert(
  "memory base/index reads retain narrow views when replacement requires a mask",
  memoryWithNarrowViews.memref.base?.name === "w0" &&
    memoryWithNarrowViews.memref.base.size === 32 &&
    memoryWithNarrowViews.memref.base.readAt === 0x4004 &&
    memoryWithNarrowViews.memref.index?.name === "w0" &&
    memoryWithNarrowViews.memref.index.size === 32 &&
    memoryWithNarrowViews.memref.index.readAt === 0x4004,
);
const memoryWithWideViews = snapshotAfter([
  write(0x4000, "x0", view("x2")),
  write(
    0x4004,
    "x1",
    new MemoryExpression(
      new IRMemoryRef(view("x0").register, 8, view("x0").register, 4),
    ),
  ),
]).regs.get("x1") as MemoryExpression;
assert(
  "matching-width memory register copies preserve entry provenance",
  memoryWithWideViews.memref.base?.name === "x2" &&
    memoryWithWideViews.memref.base.entry === true &&
    memoryWithWideViews.memref.index?.name === "x2" &&
    memoryWithWideViews.memref.index.entry === true,
);

const operandOnly = snapshotAfter([
  new IRInstruction(0x4000, 0x4004, IROpcode.Assign, [
    view("eax").register,
    new IRConstant(-1, 32),
  ]),
  new IRInstruction(0x4004, 0x4008, IROpcode.Assign, [
    view("x1").register,
    view("eax").register,
  ]),
  write(0x4008, "eax", constant(7)),
]);
assertValue(
  "operand-only constants and register copies use the same width rules",
  operandOnly.regs.get("x1"),
  0xffffffff,
);

// Both conflicting pairs have identical printed forms. The third pair uses
// two different units for the same load width and should survive the join.
for (const reverseBlocks of [false, true]) {
  for (const reversePreds of [false, true]) {
    const fn = new IRFunction("value_join", 0x6000);
    const addresses = [fn.addr, 0x6100, 0x6200, 0x6300];
    for (const addr of reverseBlocks ? addresses.reverse() : addresses) {
      fn.createBlock(addr);
    }
    const arms = [fn.createBlock(0x6100), fn.createBlock(0x6200)];
    const join = fn.createBlock(0x6300);
    for (const [i, arm] of arms.entries()) {
      fn.entryBlock.addSuccessor(arm);
      if (i) {
        arm.addInstruction(
          new IRInstruction(arm.addr, arm.addr + 4, IROpcode.Call),
        );
      }
      const load = (size: number, unit: "bits" | "bytes" = "bits") =>
        new MemoryExpression(
          new IRMemoryRef(undefined, 32, undefined, 1, size, undefined, unit),
        );
      arm.addInstruction(write(arm.addr + 4, "x1", load(i ? 64 : 8)));
      arm.addInstruction(write(arm.addr + 8, "x2", view("x0")));
      arm.addInstruction(
        write(arm.addr + 12, "x3", i ? load(8, "bytes") : load(64)),
      );
      // Operand-only stores must also give the join frozen IR values.
      for (
        const [offset, source] of [[0, new IRConstant(7, 64)], [
          8,
          view("x0").register,
        ]] as const
      ) {
        const addr = arm.addr + 16 + offset;
        arm.addInstruction(
          new IRInstruction(addr, addr + 4, IROpcode.Assign, [
            new IRMemoryRef(new IRRegister("sp", 64), offset),
            source,
          ]),
        );
      }
      for (const offset of [16, 24]) {
        const addr = arm.addr + 16 + offset;
        const size = i ? 4 : offset === 16 ? 64 : 32;
        const ref = new IRMemoryRef(
          new IRRegister("sp", 64),
          offset,
          undefined,
          1,
          size,
          undefined,
          i ? "bytes" : "bits",
        );
        arm.addInstruction(
          new IRInstruction(addr, addr + 4, IROpcode.Assign, [
            ref,
            new IRConstant(7, 64),
          ]),
        );
      }
    }
    for (const arm of reversePreds ? arms.reverse() : arms) {
      arm.addSuccessor(join);
    }
    join.addInstruction(
      new IRInstruction(join.addr, join.addr + 4, IROpcode.Ret),
    );
    const { regs, mem } = new ReachingDefsPass(nativeArch).analyze(fn).get(
      join.addr,
    )!;
    const order =
      `reverse blocks=${reverseBlocks}, predecessors=${reversePreds}`;
    assert(
      `different load widths disagree at a join (${order})`,
      regs.get("x1") === null,
    );
    assert(
      `entry and post-call reads disagree at a join (${order})`,
      regs.get("x2") === null,
    );
    assert(
      `equivalent load widths agree at a join (${order})`,
      regs.get("x3")?.integer?.bits === 64,
    );
    const stored = mem.get("sp:0");
    assert(
      `equal values need matching storage widths at a join (${order})`,
      mem.get("sp:16") === null &&
        mem.get("sp:24") instanceof ConstantExpression,
    );
    assert(
      `stores agree only for matching frozen inputs (${order})`,
      stored instanceof ConstantExpression && stored.constant.value === 7 &&
        mem.get("sp:8") === null,
    );
  }
}

{
  const fn = new IRFunction("opaque_producer_loop", 0x5800);
  const loop = fn.createBlock(fn.addr);
  const producer = new OpaqueValueExpression("allocate", "Item", [view("x0")]);
  const address = add("x0", 8);
  address.address = { bits: 32, unit: "bytes" };
  loop.addInstruction(write(fn.addr, "x1", producer));
  loop.addInstruction(write(fn.addr + 4, "x2", address));
  loop.addSuccessor(loop);
  const exits = new Map<number, Snapshot>();
  new ReachingDefsPass(nativeArch).analyze(fn, exits);
  const out = exits.get(fn.addr)?.regs;
  const frozen = out?.get("x1");
  assert(
    "revisiting the same producer converges and retains machine facts",
    frozen instanceof OpaqueValueExpression &&
      frozen.producer === producer.producer &&
      out?.get("x2")?.address?.bits === 32,
  );
}

const joinFn = new IRFunction("view_width_join", 0x6000);
const joinEntry = joinFn.createBlock(0x6000);
const leftArm = joinFn.createBlock(0x6010);
const rightArm = joinFn.createBlock(0x6020);
const join = joinFn.createBlock(0x6030);
joinEntry.addSuccessor(leftArm);
joinEntry.addSuccessor(rightArm);
leftArm.addSuccessor(join);
rightArm.addSuccessor(join);
leftArm.instructions.push(write(0x6010, "w0", constant(-1)));
rightArm.instructions.push(write(0x6020, "x0", constant(0xffffffff)));
join.instructions.push(
  write(0x6030, "x1", view("w0")),
  new IRInstruction(0x6034, 0x6038, IROpcode.Call),
);
assertValue(
  "equivalent full and zero-extending writes agree at CFG joins",
  new ReachingDefsPass(nativeArch).analyze(joinFn).get(0x6034)!.regs.get("x1"),
  0xffffffff,
);
leftArm.instructions.splice(0, 1, write(0x6010, "al", constant(1)));
rightArm.instructions.splice(0, 1, write(0x6020, "rax", constant(1)));
join.instructions.splice(0, 1, write(0x6030, "x1", view("rax")));
const partialJoin = new ReachingDefsPass(nativeArch).analyze(joinFn).get(
  0x6034,
)!;
assert(
  "partial and complete register writes do not agree at a CFG join",
  partialJoin.regs.get("rax") === null &&
    partialJoin.regs.get("x1") instanceof RegisterExpression &&
    (partialJoin.regs.get("x1") as RegisterExpression).register.readAt ===
      0x6030,
);

const loopFn = new IRFunction("narrow_self_copy", 0x7000);
const preheader = loopFn.createBlock(0x7000);
const loop = loopFn.createBlock(0x7010);
const exit = loopFn.createBlock(0x7020);
preheader.instructions.push(write(0x7000, "w0", view("x2")));
loop.instructions.push(write(0x7010, "w0", view("w0")));
exit.instructions.push(new IRInstruction(0x7020, 0x7024, IROpcode.Call));
preheader.addSuccessor(loop);
loop.addSuccessor(loop);
loop.addSuccessor(exit);
const loopPass = new ReachingDefsPass(nativeArch);
const firstLoop = loopPass.analyze(loopFn).get(0x7020)!.regs.get("x0");
const secondLoop = loopPass.analyze(loopFn).get(0x7020)!.regs.get("x0");
assert(
  "loop self-copies and repeated analysis keep narrowing idempotent",
  firstLoop?.toString() === secondLoop?.toString() &&
    (firstLoop?.toString().match(/&/g) ?? []).length === 1,
);

// A backward address is not a back-edge. An early layout sweep used to
// leave the join seeing an entry argument after the 50th reversed edge.
for (const reverse of [false, true]) {
  for (const clobber of [false, true]) {
    const fn = new IRFunction("long_arm", 0x8000);
    const entry = fn.createBlock(fn.addr);
    entry.addInstruction(write(fn.addr, "x2", constant(0x1234)));
    const join = fn.createBlock(0x8900);
    entry.addSuccessor(join);
    let tail = entry;
    for (let i = 0; i < 96; i++) {
      const addr = 0x8100 + (reverse ? 95 - i : i) * 4;
      const step = fn.createBlock(addr);
      tail.addSuccessor(step);
      if (clobber && i === 1) {
        step.addInstruction(new IRInstruction(addr, addr + 4, IROpcode.Call));
      }
      tail = step;
    }
    tail.addSuccessor(join);
    join.addInstruction(write(join.addr, "x1", reg("x2")));
    const exits = new Map();
    const state = new ReachingDefsPass(nativeArch).analyze(fn, exits).get(
      join.addr,
    )!;
    assert(
      "long switch arm " + [reverse, clobber].join(","),
      exits.size === fn.basicBlocks.size &&
        (clobber
          ? state.regs.get("x2") === null
          : state.regs.get("x2")?.toString() === "4660"),
    );
  }
}

const nativeX86 = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "rax", size: 64, offset: 640, type_str: "gpr" },
    { name: "eax", size: 32, offset: 640, type_str: "gpr" },
    { name: "ax", size: 16, offset: 640, type_str: "gpr" },
    { name: "al", size: 8, offset: 640, type_str: "gpr" },
    { name: "ah", size: 8, offset: 648, type_str: "gpr" },
    { name: "rcx", size: 64, offset: 704, type_str: "gpr" },
  ],
});
for (
  const [source, bits, expected] of [
    ["al", 8, "(rax & 255)"],
    ["ah", 8, "((rax >>> 8) & 255)"],
    ["ax", 16, "(rax & 65535)"],
    ["eax", 32, "eax"],
  ] as const
) {
  const move = new AssignExpression(
    new RegisterExpression(new IRRegister("rax", 64)),
    new RegisterExpression(new IRRegister(source, bits)),
  );
  expandZeroExtendingMove(nativeX86, move);
  assert(
    "preserve the register slice when widening " + source,
    move.src.toString() === expected,
  );
}
const shiftedWrite = snapshotAfter([
  write(0x4000, "rax", constant(0x1122)),
  write(0x4004, "ah", constant(0x55)),
  write(0x4008, "rcx", view("rax")),
], nativeX86);
assert(
  "native shifted-byte writes invalidate overlapping full-register facts",
  shiftedWrite.regs.get("rax") === null &&
    shiftedWrite.regs.get("rcx") instanceof RegisterExpression &&
    (shiftedWrite.regs.get("rcx") as RegisterExpression).register.readAt ===
      0x4008,
);
const fullWrite = snapshotAfter([
  write(0x4000, "ah", constant(0x55)),
  write(0x4004, "rax", constant(0x1122)),
  write(0x4008, "rcx", view("ah")),
], nativeX86);
assert(
  "full-register writes invalidate separate overlapping byte facts",
  fullWrite.regs.get("ah") === null &&
    maskedByteRead(fullWrite.regs.get("rcx"), "ah", 0x4008),
);
for (
  const conditionalWrite of [
    new IRInstruction(
      0x4004,
      0x4008,
      IROpcode.CJmp,
      [],
      new ConditionalEffectExpression(reg("zf"), [
        new AssignExpression(view("ah"), constant(1)),
      ]),
    ),
    new IRInstruction(0x4004, 0x4008, IROpcode.Cmov, [
      view("ah").register,
      view("al").register,
    ]),
  ]
) {
  const snapshot = snapshotAfter([
    write(0x4000, "rax", constant(0x1122)),
    conditionalWrite,
    write(0x4008, "rcx", view("rax")),
  ], nativeX86);
  assert(
    `conditional ${conditionalWrite.opcode} writes invalidate overlapping views`,
    snapshot.regs.get("rax") === null &&
      snapshot.regs.get("rcx") instanceof RegisterExpression &&
      !(snapshot.regs.get("rcx") as RegisterExpression).register.entry,
  );
}

const afterShiftedEffect = new AssignExpression(view("rcx"), view("rax"));
const shiftedEffects = new IRInstruction(
  0x4000,
  0x4004,
  IROpcode.Assign,
  [],
  afterShiftedEffect,
);
shiftedEffects.exprs = [
  new AssignExpression(view("ah"), constant(1)),
  afterShiftedEffect,
];
const multiEffectSnapshot = snapshotAfter([shiftedEffects], nativeX86);
const frozenAfterShift = multiEffectSnapshot.regs.get("rcx");
assert(
  "earlier overlapping effects prevent later reads becoming entry values",
  frozenAfterShift instanceof RegisterExpression &&
    frozenAfterShift.register.name === "rax" &&
    frozenAfterShift.register.readAt === 0x4000 &&
    !frozenAfterShift.register.entry &&
    !(afterShiftedEffect.src as RegisterExpression).register.entry,
);

const unsafeConstant = snapshotAfter([
  write(0x4000, "w0", constant(Number.MAX_SAFE_INTEGER + 1)),
]);
assert(
  "imprecise numeric constants do not create exact register facts",
  unsafeConstant.regs.get("x0") === null,
);

const signedNarrowSource = view("w1");
signedNarrowSource.register.typeInfo = TypeInfo.integer(32, true);
const fullCopyNarrowRead = snapshotAfter([
  write(0x4000, "x0", signedNarrowSource),
  write(0x4004, "x3", view("w0")),
]).regs.get("x3");
assert(
  "full-width copies still project signed narrow sources as unsigned bits",
  fullCopyNarrowRead instanceof BinaryOpExpression &&
    fullCopyNarrowRead.op === BinaryOperator.And &&
    fullCopyNarrowRead.left instanceof RegisterExpression &&
    fullCopyNarrowRead.left.register.name === "w1" &&
    fullCopyNarrowRead.left.register.entry === true &&
    fullCopyNarrowRead.right instanceof ConstantExpression &&
    fullCopyNarrowRead.right.constant.value === 0xffffffff,
);

const decrementedByte = snapshotAfter([
  write(0x4000, "ah", constant(0)),
  write(
    0x4004,
    "ah",
    new BinaryOpExpression(BinaryOperator.Sub, view("ah"), constant(1)),
  ),
  write(0x4008, "rcx", view("ah")),
], nativeX86);
assert(
  "byte arithmetic is truncated before a full-width movzx copy",
  decrementedByte.regs.get("rcx")?.toString() === "((0 - 1) & 255)",
);
assertValue(
  "negative byte constants zero-extend at their source width",
  snapshotAfter([
    write(0x4000, "ah", constant(-1)),
    write(0x4004, "rcx", view("ah")),
  ], nativeX86).regs.get("rcx"),
  255,
);
const unknownByte = view("ah");
unknownByte.register.typeInfo = TypeInfo.integer(8, true);
const widenedEntryByte = snapshotAfter(
  [write(0x4000, "rcx", unknownByte)],
  nativeX86,
).regs.get("rcx");
assert(
  "entry byte reads zero-extend the actual shifted source view",
  widenedEntryByte instanceof BinaryOpExpression &&
    widenedEntryByte.op === BinaryOperator.And &&
    widenedEntryByte.left instanceof RegisterExpression &&
    widenedEntryByte.left.register.name === "ah" &&
    widenedEntryByte.left.register.entry === true &&
    widenedEntryByte.right instanceof ConstantExpression &&
    widenedEntryByte.right.constant.value === 255,
);

const vmArch = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "v0", size: 32, offset: 0, type_str: "gpr" },
    { name: "v1", size: 32, offset: 32, type_str: "gpr" },
  ],
});
function semanticVmSnapshot(value: IRExpression, kind: "dalvik" | "hermes") {
  const fn = new IRFunction("semantic_vm_value", 0x8000);
  fn.callsPreserveRegisters = kind === "dalvik";
  if (kind === "hermes") fn.javascriptVm = "hermes";
  const block = fn.createBlock(0x8000);
  block.instructions.push(
    new IRInstruction(
      0x8000,
      0x8004,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("v0", 32)),
        value,
      ),
    ),
    new IRInstruction(
      0x8004,
      0x8008,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("v1", 32)),
        new RegisterExpression(new IRRegister("v0", 32)),
      ),
    ),
    new IRInstruction(0x8008, 0x800c, IROpcode.Call),
  );
  return new ReachingDefsPass(vmArch).analyze(fn).get(0x8008)!.regs.get("v1");
}
const objectReference = semanticVmSnapshot(
  new OpaqueValueExpression("dalvik-string", "hello", [], 0x1234),
  "dalvik",
);
assert(
  "Dalvik reference values are preserved without native integer masks",
  objectReference instanceof OpaqueValueExpression &&
    objectReference.tag === "dalvik-string" &&
    objectReference.descriptor === "hello" &&
    objectReference.payload === 0x1234,
);
assertValue(
  "Dalvik wide values survive nominally 32-bit VM slots",
  semanticVmSnapshot(constant(0x123456789abcdefn, 64), "dalvik"),
  0x123456789abcdefn,
);
const floatingLiteral = constant(1.5, 32);
floatingLiteral.constant.typeInfo = new TypeInfo("float", 32);
const floatingValue = semanticVmSnapshot(floatingLiteral, "dalvik");
assert(
  "Dalvik floating values remain semantic floating literals",
  floatingValue instanceof ConstantExpression &&
    floatingValue.constant.value === 1.5 &&
    floatingValue.constant.typeInfo?.name === "float",
);
const hermesValue = semanticVmSnapshot(
  new OpaqueValueExpression("hermes-object", "object-value"),
  "hermes",
);
assert(
  "Hermes values remain semantic values in 32-bit VM registers",
  hermesValue instanceof OpaqueValueExpression &&
    hermesValue.tag === "hermes-object" &&
    hermesValue.descriptor === "object-value",
);

assertValue(
  "known high-byte writes preserve low and upper bits",
  snapshotAfter([
    write(0x4000, "rax", constant(0x11223344)),
    write(0x4004, "ah", constant(0xaa)),
  ]).regs.get("rax"),
  0x1122aa44,
);
for (
  const insts of [
    [write(0x4004, "al", constant(59))],
    [write(0x4000, "rax", constant(0)), write(0x4004, "al", view("x2"))],
  ]
) {
  assert(
    "partial writes with unknown bits remain unknown",
    snapshotAfter(insts).regs.get("rax") === null,
  );
}

{
  const fn = new IRFunction("kernel_clobbers", 0x6000);
  const block = fn.createBlock(0x6000);
  const transition = new IRInstruction(
    0x6008,
    0x600a,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression("syscall", []),
  );
  transition.syscallClobbers = ["rax"];
  block.instructions.push(
    write(0x6000, "rax", constant(41)),
    write(0x6004, "x1", constant(7)),
    transition,
    new IRInstruction(0x600a, 0x600c, IROpcode.Ret),
  );
  const snapshot = new ReachingDefsPass(nativeArch).analyze(fn).get(0x600a)!;
  assert(
    "syscall result kills the pre-call number",
    snapshot.regs.get("rax") === null,
  );
  assertValue("kernel-preserved inputs survive", snapshot.regs.get("x1"), 7);
}

{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: ["x8", "x19", "x20"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
  });
  const result = snapshotAfter([
    write(
      0x4000,
      "x19",
      new MemoryExpression(new IRMemoryRef(reg("x8").register, 0)),
    ),
    write(0x4004, "x20", constant(42)),
    new IRInstruction(0x4008, 0x400c, IROpcode.Call),
    write(0x400c, "x0", reg("x19")),
  ], arch);
  assert(
    "a saved pointer is not reloaded through a call-clobbered register",
    result.regs.get("x0")?.toString() === "x19" &&
      result.regs.get("x20")?.toString() === "42",
  );
}

// An unconditional packet write must reach both successors even if another
// slot is guarded. The taken slot alone cannot define a value at the join.
for (const guardFirst of [true, false]) {
  const fn = new IRFunction("packet_join", 0x9000);
  const entry = fn.createBlock(fn.addr);
  const left = fn.createBlock(0x9010),
    right = fn.createBlock(0x9020),
    join = fn.createBlock(0x9030);
  entry.addSuccessor(left);
  entry.addSuccessor(right);
  left.addSuccessor(join);
  right.addSuccessor(join);
  const guard = new ConditionalEffectExpression(view("x0"), [
    new AssignExpression(view("x2"), constant(3)),
  ]);
  const always = new AssignExpression(view("x1"), constant(9));
  const packet = new IRInstruction(0x9008, 0x9010, IROpcode.CJmp);
  packet.exprs = guardFirst ? [guard, always] : [always, guard];
  packet.expr = packet.exprs.at(-1);
  entry.instructions.push(
    write(0x9000, "x1", constant(1)),
    write(0x9004, "x2", constant(2)),
    packet,
  );
  join.instructions.push(
    new IRInstruction(join.addr, join.addr + 4, IROpcode.Ret),
  );
  const facts =
    new ReachingDefsPass(nativeArch).analyze(fn).get(join.addr)!.regs;
  const result = facts.get("x1");
  assert(
    "unconditional packet write reaches a join",
    result instanceof ConstantExpression && Number(result.constant.value) === 9,
  );
  assert(
    "guarded packet write cannot forward either value",
    facts.get("x2") === null,
  );
}

// A snapshot can replay the expression for a saved load only while its
// bytes are unchanged on every path from the producer.
for (const offset of [4, 8]) {
  const fn = new IRFunction("saved_load", 0xa000);
  const entry = fn.createBlock(fn.addr);
  const update = fn.createBlock(0xa010);
  const join = fn.createBlock(0xa020);
  entry.addSuccessor(update);
  entry.addSuccessor(join);
  update.addSuccessor(join);
  const word = (at: number, bits: number) =>
    new MemoryExpression(
      new IRMemoryRef(new IRRegister("sp", 64), at, undefined, 1, bits),
    );
  entry.instructions.push(
    write(entry.addr, "x1", word(0, 64)),
    write(entry.addr + 4, "x2", add("x1", 1)),
  );
  update.instructions.push(
    new IRInstruction(
      update.addr,
      update.addr + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(word(offset, 32), constant(3, 32)),
    ),
  );
  join.instructions.push(
    new IRInstruction(join.addr, join.addr + 4, IROpcode.Ret),
  );
  const result = new ReachingDefsPass(nativeArch).analyze(fn).get(join.addr)!;
  for (const name of ["x1", "x2"]) {
    assert(
      "saved load agrees only across disjoint writes " + name + " " + offset,
      Boolean(result.regs.get(name)) === (offset === 8),
    );
  }
}

{
  const captured = reg("x2");
  captured.register.temporary = true;
  const slot = new MemoryExpression(
    new IRMemoryRef(reg("x1").register, 0, undefined, 1, 64),
  );
  const read = new IRInstruction(0x4000, 0x4004, IROpcode.Assign);
  read.exprs = [
    new AssignExpression(captured, slot),
    new AssignExpression(reg("x0"), captured),
  ];
  const reuse = new IRInstruction(
    0x4004,
    0x4008,
    IROpcode.Assign,
    [],
    new AssignExpression(slot, constant(90)),
  );
  const saved = () => snapshotAfter([read, reuse]).regs.get("x0");
  assert(
    "a captured value survives overwriting its original address",
    saved() === captured,
  );
  captured.register.temporary = false;
  assert(
    "a plain register copy cannot justify replaying a stale load",
    saved() === null,
  );
}

for (const pure of [false, true]) {
  const arch = ArchModel.fromRegisterProfile({
    reg_info: ["x19", "x20", "x21", "sp"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
  });
  const call = new IRInstruction(0x4010, 0x4014, IROpcode.Call);
  call.callStorage = {
    argumentRegisters: [],
    preservedRegisters: ["x19", "x20", "x21", "sp"],
    returnRegisters: ["x21"],
  };
  if (pure) {
    call.callSummary = {
      address: 1,
      name: "leaf",
      attributes: functionAttributes(),
      variadic: false,
      doesNotReturn: false,
      effects: { memory: "none", returns: true, mayThrow: false },
    };
  }
  const load = new MemoryExpression(
    new IRMemoryRef(reg("x20").register, 0, undefined, 1, 64),
  );
  const slot = new MemoryExpression(
    new IRMemoryRef(reg("sp").register, 0, undefined, 1, 64),
  );
  const state = snapshotAfter([
    write(
      0x4000,
      "x19",
      new BinaryOpExpression(BinaryOperator.Add, load, constant(1)),
    ),
    write(0x4004, "x21", constant(9)),
    new IRInstruction(
      0x4008,
      0x400c,
      IROpcode.Assign,
      [],
      new AssignExpression(slot, constant(42)),
    ),
    call,
  ], arch);
  assert(
    "memory proof controls nested loads and outgoing stack data " + pure,
    !!state.regs.get("x19") === pure && !!state.mem.get("sp:0") === pure,
  );
  assert(
    "explicit return overrides preservation",
    state.regs.get("x21") === null,
  );
}

{
  const fn = new IRFunction("partial_graph", 0xf000);
  const entry = fn.createBlock(fn.addr);
  const join = fn.createBlock(0xf010);
  entry.addSuccessor(join);
  new IRFunction("external", 0xf020).createBlock(0xf020).addSuccessor(join);
  entry.instructions.push(write(entry.addr, "x1", constant(9)));
  join.instructions.push(
    new IRInstruction(join.addr, join.addr + 4, IROpcode.Ret),
  );
  const state = new ReachingDefsPass(nativeArch).analyze(fn).get(join.addr)!;
  assert(
    "an unavailable arm cannot agree with a known constant",
    state.regs.get("x1") === null,
  );
}
