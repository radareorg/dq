// test/stack-slot-test.ts
// Focused tests for stack slot identity and store-slot recovery.

import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import {
  entryFrame,
  OutgoingStackSlots,
  retainStackMoves,
  stackSlotFromBaseOffset,
  StackSlotNameMap,
  stackStoreSlotFromInstruction,
} from "../src/structurer/StackSlot.ts";

import { LocalVarMapper } from "../src/structurer/LocalVarMapper.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

const slots = new StackSlotNameMap();
const x29Slot = stackSlotFromBaseOffset("x29", -16);
const fpSlot = stackSlotFromBaseOffset("fp", -16);
assert("frame aliases canonicalize", !!x29Slot && !!fpSlot);
slots.setSlot(x29Slot!, "local_10h");
assert(
  "x29 slot resolves through fp alias",
  slots.getSlot(fpSlot!) === "local_10h",
);

const stackSlot = stackSlotFromBaseOffset("sp", 16);
const frameSlot = stackSlotFromBaseOffset("fp", -16);
assert(
  "opposite-sign stack/frame slots are distinct",
  !!stackSlot && !!frameSlot,
);
const distinct = new StackSlotNameMap();
distinct.setSlot(frameSlot!, "frame_local");
assert(
  "no absolute-offset aliasing",
  distinct.getSlot(stackSlot!) === undefined,
);

const x8 = new IRRegister("x8", 64);
const sp = new IRRegister("sp", 64);
const badExprSlot = new IRMemoryRef(x8, 0, undefined, 1, 64);
const realStoreSlot = new IRMemoryRef(sp, 0, undefined, 1, 64);
const strInst = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [x8, realStoreSlot],
  new AssignExpression(
    new MemoryExpression(badExprSlot),
    new RegisterExpression(x8),
  ),
  undefined,
  "str",
);
strInst.opType = "store";
const recovered = stackStoreSlotFromInstruction(strInst);
assert("arm str recovers memory operand slot", recovered?.base === "sp");
assert("arm str recovers memory operand offset", recovered?.offset === 0);

const indexed = new IRMemoryRef(sp, 16, x8, 8, 64);
const masked = new IRMemoryRef(sp, 16, undefined, 1, 64);
masked.addressMask = 0xffff;
distinct.setSlot(stackSlot!, "outgoing");
for (const ref of [indexed, masked]) {
  assert(
    "dynamic addresses cannot read or rename the fixed slot at the same displacement",
    !distinct.getMemoryRef(ref) && !distinct.setMemoryRef(ref, "dynamic") &&
      distinct.getSlot(stackSlot!) === "outgoing",
  );
  const inst = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Assign,
    [x8, realStoreSlot],
    new AssignExpression(new MemoryExpression(ref), new RegisterExpression(x8)),
  );
  inst.opType = "store";
  assert(
    "a simplified operand cannot hide a dynamic store destination",
    !stackStoreSlotFromInstruction(inst),
  );
}

const displayOnlyStrInst = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [x8, new IRRegister("[sp]", 64)],
  new AssignExpression(
    new MemoryExpression(badExprSlot),
    new RegisterExpression(x8),
  ),
  undefined,
  "str",
);
const displayOnly = stackStoreSlotFromInstruction(displayOnlyStrInst);
assert(
  "display-only bracketed stack operand is ignored",
  displayOnly === undefined,
);

// Profile roles distinguish Xtensa's a1 from the same spelling on other ISAs.
{
  const { ArchModel } = await import("../src/arch/ArchUtils.ts");
  const xtensa = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "a1" }],
    reg_info: [{ name: "a1", size: 32, offset: 0, type_str: "gpr" }],
  });
  const mips = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }],
    reg_info: [{ name: "a1", size: 32, offset: 0, type_str: "gpr" }, {
      name: "sp",
      size: 32,
      offset: 32,
      type_str: "gpr",
    }],
  });
  const map = new StackSlotNameMap(xtensa);
  const slot = stackSlotFromBaseOffset("a1", 12, 32, xtensa)!;
  map.setSlot(slot, "saved_word");
  const ref = new IRMemoryRef(new IRRegister("a1", 32), 12, undefined, 1, 32);
  assert(
    "profile-defined SP identifies a stack slot",
    map.getMemoryRef(ref) === "saved_word",
  );
  assert(
    "MIPS a1 remains an ordinary argument register",
    stackSlotFromBaseOffset("a1", 12, 32, mips) === undefined,
  );
}

import { stackSlotFromMemoryRef } from "../src/structurer/StackSlot.ts";
const byte = new IRMemoryRef(sp, 16, undefined, 1, 1, undefined, "bytes");
assert(
  "a byte names the same local but keeps its own bit width",
  distinct.getMemoryRef(byte) === "outgoing" &&
    stackSlotFromMemoryRef(byte)?.width === 8,
);

{
  const arch = ArchModel.fromRegisterProfile();
  const sp = new IRRegister("sp", 64);
  const saved = new IRMemoryRef(sp, 32), local = new IRMemoryRef(sp, 32);
  const adjust = (name: string, amount: number) =>
    new AssignExpression(
      new RegisterExpression(new IRRegister(name, 64)),
      new BinaryOpExpression(
        amount < 0 ? BinaryOperator.Sub : BinaryOperator.Add,
        new RegisterExpression(sp),
        new ConstantExpression(new IRConstant(Math.abs(amount), 64)),
      ),
    );
  const frame = entryFrame(
    [
      adjust("sp", -96),
      new AssignExpression(
        new MemoryExpression(saved),
        new RegisterExpression(new IRRegister("x24", 64)),
      ),
      adjust("fp", 80),
      adjust("sp", -1600),
    ].map((e, i) => new IRInstruction(i, i + 1, IROpcode.Assign, [], e)),
    arch,
  );
  const names = new StackSlotNameMap(arch, frame);
  names.setMemoryRef(local, "buffer");
  names.setMemoryRef(new IRMemoryRef(sp, 1632), "spill");
  assert(
    "the frame pointer keeps its position across another allocation",
    frame?.fp === -16 && frame.sp === -1696,
  );
  assert(
    "a save between allocations cannot initialize the later local",
    names.getMemoryRef(saved) === "spill" &&
      names.getMemoryRef(local) === "buffer",
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "a1" }],
    reg_info: [{ name: "a1", size: 32, offset: 0, type_str: "gpr" }, {
      name: "tos",
      size: 32,
      offset: 0,
      type_str: "gpr",
      parent: "a1",
    }],
  });
  const sp = new IRRegister("a1", 32);
  const slots = new OutgoingStackSlots(arch, new Set());
  const operand = new IRInstruction(4, 8, IROpcode.Add, [
    sp,
    new IRConstant(4, 32),
  ]);
  const direct = new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [],
    new AssignExpression(sp, new ConstantExpression(new IRConstant(0, 32))),
  );
  const unknown = new IRInstruction(12, 16, IROpcode.Nop);
  unknown.opType = "store";
  assert(
    "SP aliases share the profile base",
    stackSlotFromBaseOffset("tos", 4, 32, arch)?.base === "a1",
  );
  assert(
    "SP writes stop outgoing argument recovery",
    !slots.effects(operand) && !slots.effects(direct),
  );
  assert(
    "an unknown store blocks older outgoing values",
    !slots.effects(unknown),
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "sp" }],
    reg_info: [{ name: "sp", size: 64, offset: 0, type_str: "gpr" }],
  });
  const slots = new OutgoingStackSlots(arch, new Set());
  const pair = new IRInstruction(4, 8, IROpcode.Invalid);
  const sp = new IRRegister("sp", 64);
  pair.exprs = [0, 8].map((n) =>
    new AssignExpression(
      new MemoryExpression(new IRMemoryRef(sp, n, undefined, 1, 64)),
      new ConstantExpression(new IRConstant(n, 64)),
    )
  );
  assert(
    "fully lifted paired stores supply both outgoing arguments",
    slots.effects(pair)?.length === 2,
  );
  pair.exprs.push(
    new AssignExpression(
      new RegisterExpression(sp),
      new ConstantExpression(new IRConstant(16, 64)),
    ),
  );
  assert("writeback stops the search", !slots.effects(pair));
}

for (
  const mode of [
    "confirmed",
    "conflict",
    "one save",
    "ambiguous",
    "partial pointer",
    "fixed displacement",
    "incoming stack argument",
    "no site",
  ]
) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "rsp" }],
    reg_info: [{ name: "rsp", size: 64, offset: 0, type_str: "gpr" }],
  });
  const ir = new IRFunction("example", 4);
  ir.callingConvention = { name: "amd64", args: [] };
  const sp = new IRRegister("rsp", 64);
  const reg = new RegisterExpression(new IRRegister("rax", 64));
  const memory = (off: number, bits = 64) =>
    new MemoryExpression(new IRMemoryRef(sp, off, undefined, 1, bits));
  ir.localVarFacts = ["saved", "other", "size"].map((name, i) => ({
    name,
    source: "afvj",
    confidence: "high",
    kind: "local",
    type: mode === "partial pointer" && i === 2
      ? new TypeInfo("void *", 64, true)
      : TypeInfo.integer(64),
    storage: {
      kind: "stack",
      base: "rsp",
      baseRole: "stack",
      offset: [40, mode === "conflict" ? 56 : 48, 72][i],
      width: 64,
    },
  }));
  function move(
    at: number,
    e: AssignExpression,
    reads: string[],
    writes: string[],
    mnemonic = "mov",
  ) {
    const i = new IRInstruction(
      at,
      at + 4,
      IROpcode.Assign,
      [],
      e,
      undefined,
      mnemonic,
    );
    i.variableAccess = { source: "afvxj", reads, writes };
    ir.addInstruction(i, 4);
    return i;
  }
  move(4, new AssignExpression(memory(8), reg), [], ["saved"]);
  if (mode !== "one save") {
    move(8, new AssignExpression(memory(16), reg), [], ["other"]);
  }
  const load = memory(40, 32);
  move(
    12,
    new AssignExpression(reg, load),
    mode === "ambiguous"
      ? ["saved", "size"]
      : mode === "no site"
      ? []
      : ["size"],
    [],
  );
  const lea = new BinaryOpExpression(
    BinaryOperator.Add,
    new RegisterExpression(sp),
    new ConstantExpression(new IRConstant(40, 64)),
  );
  const address = memory(40).memref;
  move(16, new AssignExpression(reg, lea), ["size"], [], "lea").operands = [
    reg.register,
    address,
  ];
  ir.addInstruction(new IRInstruction(20, 24, IROpcode.Call), 4);
  ir.addInstruction(
    new IRInstruction(
      24,
      28,
      IROpcode.Sub,
      [],
      new AssignExpression(
        new RegisterExpression(sp),
        new BinaryOpExpression(
          BinaryOperator.Sub,
          new RegisterExpression(sp),
          new ConstantExpression(new IRConstant(32, 64)),
        ),
      ),
    ),
    4,
  );
  const later = memory(40);
  move(28, new AssignExpression(reg, later), ["saved"], []);
  if (mode === "fixed displacement") later.memref.offset = 8;
  if (mode === "incoming stack argument") {
    ir.localVarFacts.push({
      ...ir.localVarFacts[0],
      name: "stack_arg",
      kind: "arg",
      storage: { kind: "stack", baseRole: "stack", base: "rsp", offset: 104 },
    });
  }
  const slots = new LocalVarMapper().buildLocalVarMap(ir, arch);
  const copy = memory(40, 32).memref;
  copy.base = Object.assign(new IRRegister("rsp", 64), { readAt: 12 });
  const shifted = ![
    "one save",
    "conflict",
    "fixed displacement",
    "incoming stack argument",
  ].includes(mode);
  const expected = mode === "confirmed"
    ? "size"
    : shifted
    ? undefined
    : "saved";
  assert(
    "moving SP " + mode,
    slots.getMemoryRef(load.memref) === expected &&
      slots.getMemoryRef(copy) === expected &&
      slots.getMemoryRef(later.memref) ===
        (mode === "fixed displacement" ? undefined : "saved") &&
      slots.getMemoryRef(address) === (shifted ? "size" : "saved") &&
      slots.stackAddresses.get(lea) === (shifted ? "size" : undefined),
  );
}

{
  const arch = ArchModel.fromRegisterProfile();
  function move(
    addr: number,
    store: boolean,
    disp: number,
    size: number,
    base = "rsp",
    mnemonic = "mov",
  ) {
    const inst = new IRInstruction(
      addr,
      addr + 1,
      IROpcode.Assign,
      [],
      undefined,
      undefined,
      mnemonic,
    );
    const mem = { type: "mem", rw: store ? 2 : 1, disp, size, base };
    const reg = { type: "reg", value: "rax", rw: store ? 1 : 2 };
    inst.operandSource = "opex";
    inst.opex = { operands: store ? [mem, reg] : [reg, mem] };
    return inst;
  }
  const indexed = move(6, true, 8, 4);
  indexed.opex!.operands![0].index = "rax";
  const segmented = move(7, true, 8, 4);
  segmented.opex!.operands![0].segment = "fs";
  const partial = move(8, true, 8, 4);
  partial.unlifted = ["unknown"];
  const retained = new Set([100]);
  retainStackMoves(
    [
      move(1, true, 4, 8),
      move(2, true, 4, 4),
      move(3, true, 8, 4, "rbp"),
      move(4, true, 8, 4, "esp"),
      move(5, true, 8, 4, "rsp", "push"),
      indexed,
      segmented,
      partial,
      move(9, false, 8, 1, "rsp", "movzx"),
      move(10, true, 8, 4),
      move(11, true, -16, 8),
      move(12, false, -16, 8),
      move(13, true, 0, 4, "esp"),
      move(14, false, 0, 4, "esp"),
    ],
    arch,
    retained,
  );
  assert(
    "overlapping fixed stack reads keep their stores and existing effects",
    retained.has(1) && retained.has(11) && retained.has(13) &&
      retained.has(100),
  );
  assert(
    "touching, unrelated, implicit, dynamic and later stores stay separate",
    retained.size === 4,
  );
}
