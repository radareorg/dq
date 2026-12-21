// test/arch-model-test.ts
// Focused tests for register-profile backed architecture facts.

import { ArchModel } from "../src/arch/ArchUtils.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

{
  const arch = new ArchModel();
  assert(
    "without a result role the model cannot name or alias scalar storage",
    arch.returnStorageForType("int") === undefined &&
      arch.primaryReturnRegisterAliases().length === 0 &&
      arch.returnRegisterAliases().length === 0 &&
      !arch.isPrimaryReturnRegister("x0") && !arch.isReturnRegister("rax"),
  );
  const cc = { args: [], ret: "eax" };
  const local = arch.forFunction(cc);
  assert(
    "a convention supplies the missing result for a function or its callee",
    local.primaryReturnRegisterName() === cc.ret &&
      local.isPrimaryReturnRegister("eax") && !local.isReturnRegister("x0") &&
      arch.callStorage(cc, false, false)?.returnRegister === cc.ret,
  );
}

const overlappingViews = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "rax", size: 64, offset: 640, type_str: "gpr" },
    { name: "eax", size: 32, offset: 640, type_str: "gpr" },
    { name: "ax", size: 16, offset: 640, type_str: "gpr" },
    { name: "al", size: 8, offset: 640, type_str: "gpr" },
    { name: "ah", size: 8, offset: 648, type_str: "gpr" },
    { name: "rcx", size: 64, offset: 704, type_str: "gpr" },
    { name: "xmm0", size: 128, offset: 640, type_str: "fpu" },
    { name: "invalid_start", size: 64, offset: -1, type_str: "gpr" },
    { name: "invalid_width", size: 0, offset: 650, type_str: "gpr" },
    {
      name: "invalid_end",
      size: Number.MAX_SAFE_INTEGER,
      offset: 652,
      type_str: "gpr",
    },
  ],
});
assert(
  "profile bit ranges identify shifted register overlaps",
  overlappingViews.overlappingRegisters("ah").has("rax") &&
    overlappingViews.overlappingRegisters("ah").has("ax"),
);
assert(
  "adjacent byte views do not overlap",
  !overlappingViews.overlappingRegisters("ah").has("al"),
);
assert(
  "overlap keeps independent register banks separate",
  !overlappingViews.overlappingRegisters("rax").has("xmm0"),
);
assert(
  "register banks retain profile evidence",
  overlappingViews.registerBank("rax") === "gpr" &&
    overlappingViews.registerBank("xmm0") === "fpu",
);
assert(
  "missing register banks remain unknown",
  overlappingViews.registerBank("missing") === undefined &&
    ArchModel.fromRegisterProfile().registerBank("rax") === undefined,
);
assert(
  "adjacent full registers do not overlap",
  !overlappingViews.overlappingRegisters("rax").has("rcx"),
);
assert(
  "overlap does not turn shifted views into equivalent aliases",
  !overlappingViews.sameRegister("ah", "al") &&
    !overlappingViews.sameRegister("ah", "rax") &&
    overlappingViews.canonicalRegister("ah") === "ah",
);
assert(
  "invalid profile ranges provide no overlap evidence",
  !overlappingViews.overlappingRegisters("rax").has("invalid_start") &&
    !overlappingViews.overlappingRegisters("rax").has("invalid_width") &&
    !overlappingViews.overlappingRegisters("rax").has("invalid_end"),
);
{
  const views = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "pair", size: 16, offset: 0 },
      { name: "first", size: 8, offset: 0, parent: "pair" },
      { name: "second", size: 8, offset: 8, parent: "pair" },
    ],
  });
  assert(
    "explicit parents preserve different starting positions",
    views.sameRegister("first", "pair") &&
      !views.sameRegister("pair", "second") &&
      !views.sameRegister("second", "pair") &&
      !views.registerWriteDefines("first", "second") &&
      views.overlappingRegisters("second").has("pair"),
  );
}
const model = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "x8", size: 64, offset: 0, type_str: "gpr" }],
  alias_info: [],
});
const initial = model.registerViews("x8");
model.applyCallingConvention(["x8"]);
assert(
  "convention aliases refresh the read-only views",
  !initial.has("w8") && model.registerViews("x8").has("w8"),
);
const returnedOverlaps = overlappingViews.overlappingRegisters("ah");
returnedOverlaps.clear();
returnedOverlaps.add("invented");
assert(
  "mutating returned overlaps cannot change profile facts",
  overlappingViews.overlappingRegisters("ah").has("rax") &&
    !overlappingViews.overlappingRegisters("ah").has("invented"),
);

const unsortedViews = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "tail", size: 16, offset: 24, type_str: "gpr" },
    { name: "head", size: 16, offset: 0, type_str: "gpr" },
    { name: "middle", size: 24, offset: 8, type_str: "gpr" },
    { name: "adjacent", size: 8, offset: 40, type_str: "gpr" },
    { name: "other_bank", size: 64, offset: 0, type_str: "fpu" },
    { name: "head_alias", aliases: ["head"] },
  ],
});
assert(
  "unsorted range overlaps retain profile order after explicit aliases",
  [...unsortedViews.overlappingRegisters("middle")].join(",") ===
    "middle,tail,head",
);
assert(
  "overlap indexing does not join transitively overlapping ranges",
  [...unsortedViews.overlappingRegisters("head")].join(",") ===
      "head_alias,head,middle" &&
    [...unsortedViews.overlappingRegisters("tail")].join(",") ===
      "tail,middle",
);
assert(
  "an alias without a range does not inherit physical overlap evidence",
  [...unsortedViews.overlappingRegisters("head_alias")].join(",") ===
    "head_alias,head",
);

const conventionProfile = {
  reg_info: [
    { name: "x4", size: 64, offset: 0, type_str: "gpr" },
    { name: "x5", size: 64, offset: 64, type_str: "gpr" },
    { name: "x6", size: 64, offset: 128, type_str: "gpr" },
  ],
};
{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "x4" }],
    reg_info: [
      { name: "x4", size: 64, offset: 0 },
      { name: "w4", size: 32, offset: 64 },
      { name: "zero", size: 32, offset: -1 },
      { name: "unmapped", size: 32, offset: -1 },
    ],
  });
  assert(
    "a width spelling cannot merge two declared storage locations",
    !arch.sameRegister("x4", "w4") && arch.argumentIndex("w4") === -1,
  );
  assert(
    "a sentinel offset cannot merge independent registers",
    !arch.sameRegister("zero", "unmapped"),
  );
  const method = arch.forFunction({
    args: ["w4"],
    self: "x4",
    error: "status",
  });
  const sibling = method.forFunction();
  assert(
    "function roles always start from the physical profile",
    method.errorRegisterName() === "status" &&
      method.argumentIndex("x4") === 1 &&
      sibling.argumentIndex("x4") === 0 && !sibling.selfRegisterName() &&
      !sibling.errorRegisterName(),
  );
}
{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "A0", reg: "first" }, {
      role_str: "R0",
      reg: "out",
    }, { role_str: "R1", reg: "old" }],
    reg_info: ["first", "out", "old", "new", "tail", "owner", "status"].map(
      (name, i) => ({
        name,
        size: 64,
        offset: i * 64,
        aliases: [name + "_lo"],
      }),
    ),
  });
  const local = arch.copy();
  local.applyCallingConvention(["owner_lo"], "new", "owner", ["new", "tail"]);
  assert(
    "one receiver slot even when its spelling differs",
    local.getArgumentRegisters().length === 1 &&
      local.argumentIndex("owner") === 0,
  );
  assert(
    "an explicit result list replaces the old result identities",
    local.isPrimaryReturnRegister("new_lo") &&
      local.isReturnRegister("tail_lo") &&
      !local.isReturnRegister("out") && !local.isReturnRegister("old"),
  );
  assert(
    "a sibling keeps default argument and result slots",
    arch.argumentIndex("first_lo") === 0 && arch.isReturnRegister("old_lo") &&
      !arch.isReturnRegister("tail"),
  );
}
const baseViews = ArchModel.fromRegisterProfile(conventionProfile);
const conventionViews = baseViews.copy();
assert(
  "profile overlaps initially exclude absent calling-convention aliases",
  !conventionViews.overlappingRegisters("x4").has("w4") &&
    !conventionViews.overlappingRegisters("x5").has("w5") &&
    !conventionViews.overlappingRegisters("x6").has("w6"),
);
conventionViews.applyCallingConvention(["x4"], "x6", "x5");
conventionViews.setTemporaryRegisters([["synthetic", 32]]);
conventionViews.clearArgumentRegisters();
assert(
  "overlap queries retain calling-convention argument, return and self aliases",
  conventionViews.overlappingRegisters("x4").has("w4") &&
    conventionViews.overlappingRegisters("x5").has("w5") &&
    conventionViews.overlappingRegisters("x6").has("w6"),
);
assert(
  "function-specific aliases, return registers and temporaries stay in the copy",
  !baseViews.overlappingRegisters("x4").has("w4") &&
    !baseViews.isReturnRegister("x6") &&
    !baseViews.isRegister("synthetic"),
);
assert(
  "overlaps without profile ranges retain name-based fallbacks",
  [...ArchModel.fromRegisterProfile().overlappingRegisters("rax")].join(",") ===
      "rax,eax" &&
    [...conventionViews.overlappingRegisters("unknown")].join(",") ===
      "unknown",
);

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "R0", reg: "x0" },
    { role_str: "R1", reg: "x1" },
    { role_str: "F0", reg: "d0" },
    { role_str: "SP", reg: "sp" },
    { role_str: "BP", reg: "fp" },
    { role_str: "PC", reg: "pc" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { type_str: "fpu", name: "s0", size: 32, offset: 0 },
    { type_str: "fpu", name: "d0", size: 64, offset: 0 },
    { name: "sp", size: 64, offset: 256 },
    { name: "fp", size: 64, offset: 512, aliases: ["x29"] },
    { name: "x29", size: 64, offset: 512, parent: "fp" },
    { name: "pc", size: 64, offset: 1024 },
  ],
};

const arm = ArchModel.fromRegisterProfile(arm64Profile);
assert(
  "argument registers come from profile",
  arm.getArgumentRegisters()[0] === "x0",
);
assert("argument aliases resolve by profile", arm.argumentIndex("w1") === 1);
assert("return aliases resolve by profile", arm.isReturnRegister("w0"));
assert(
  "secondary return slots remain return registers",
  arm.isReturnRegister("w1"),
);
assert(
  "return value slots preserve profile order",
  arm.returnValueRegisters().join(",") === "x0,x1",
);
assert(
  "scalar call results use only the primary return register",
  arm.isPrimaryReturnRegister("w0") && !arm.isPrimaryReturnRegister("w1"),
);
assert(
  "AArch64 float call results use the 32-bit F0 view",
  arm.returnStorageForType("jfloat") === "s0" &&
    arm.returnStorageForType("float") === "s0",
);
assert(
  "AArch64 double call results use the 64-bit F0 view",
  arm.returnStorageForType("jdouble") === "d0" &&
    arm.returnStorageForType("double") === "d0",
);
assert(
  "ordinary scalar call results stay in the primary result bank",
  arm.returnStorageForType("jint") === "x0" &&
    arm.returnStorageForType("void") === undefined,
);
assert(
  "floating result aliases do not mix incompatible widths",
  arm.returnStorageAliases("s0").join(",") === "s0" &&
    arm.returnStorageAliases("d0").join(",") === "d0",
);
assert("canonical register uses parent", arm.canonicalRegister("w1") === "x1");
assert("stack pointer comes from profile", arm.isStackPointer("sp"));
assert("frame pointer aliases come from profile", arm.isFramePointer("x29"));
assert("program counter comes from profile", arm.isProgramCounter("pc"));
assert(
  "gpr r15 is not a program counter with a profile",
  !arm.isProgramCounter("r15"),
);
assert(
  "pointer size uses canonical register width",
  arm.pointerSizeForRegister("w1") === 8,
);

arm.applyCallingConvention([], "x20");
assert(
  "per-function calling convention overrides the primary return register",
  arm.isPrimaryReturnRegister("x20") && !arm.isPrimaryReturnRegister("x0"),
);
assert(
  "calling-convention overrides retain secondary result slots",
  arm.returnValueRegisters().join(",") === "x20,x1",
);

const fallback = ArchModel.fromRegisterProfile();
assert(
  "unknown arch has no argument registers",
  fallback.getArgumentRegisters().length === 0,
);
assert(
  "unknown arch records diagnostic",
  fallback.getDiagnostics().some((msg) =>
    msg.includes("argument registers disabled")
  ),
);
assert(
  "unknown arch does not invent ordered multi-result slots",
  fallback.returnValueRegisters().length === 0,
);
const gappedResults = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "R0", reg: "x0" },
    { role_str: "R2", reg: "x2" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "x2", size: 64, offset: 128 },
  ],
});
assert(
  "ordered result slots stop at the first profile gap",
  gappedResults.returnValueRegisters().join(",") === "x0",
);
assert("fallback recognizes x86 stack pointer", fallback.isStackPointer("rsp"));
assert("fallback recognizes rip as pc", fallback.isProgramCounter("rip"));
assert(
  "fallback never treats gpr r15 as pc",
  !fallback.isProgramCounter("r15"),
);
assert(
  "fallback recognizes lr as link register",
  fallback.isLinkRegister("lr"),
);
assert(
  "fallback pointer size comes from register name",
  fallback.pointerSizeForRegister("edi") === 4,
);

const vmProfile = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "PC", reg: "pc" }],
  reg_info: [
    { type_str: "gpr", name: "r0", size: 32, offset: 0 },
    { type_str: "gpr", name: "r1", size: 32, offset: 32 },
    { type_str: "gpr", name: "pc", size: 32, offset: 64 },
  ],
});
assert(
  "a register VM with no A-register aliases is not a stack ABI",
  !vmProfile.usesStackArguments(),
);
assert(
  "only the absent profile assumes x30 can be the link register",
  fallback.isLinkRegister("x30") && !vmProfile.isLinkRegister("x30"),
);
assert(
  "a register VM with no R-register alias does not invent an r0 result",
  !vmProfile.isReturnRegister("r0") &&
    vmProfile.primaryReturnRegisterAliases().length === 0,
);
const cdeclProfile = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "SP", reg: "esp" }],
  reg_info: [{ type_str: "gpr", name: "esp", size: 32, offset: 0 }],
});
assert(
  "a no-register calling convention with a stack pointer is a stack ABI",
  cdeclProfile.usesStackArguments(),
);

// --- flag registers and offset-based aliasing --------------------------------

const flaggedProfile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "SP", reg: "sp" },
  ],
  reg_info: [
    { type_str: "gpr", name: "x8", size: 64, offset: 512 },
    { type_str: "gpr", name: "w8", size: 32, offset: 512 },
    { type_str: "gpr", name: "x0", size: 64, offset: 0 },
    { type_str: "gpr", name: "w0", size: 32, offset: 0 },
    { type_str: "gpr", name: "sp", size: 64, offset: 1984 },
    { type_str: "flg", name: "vf", size: 1, offset: 4096 },
    { type_str: "flg", name: "zf", size: 1, offset: 4097 },
  ],
};

const flagged = ArchModel.fromRegisterProfile(flaggedProfile);
assert("flag registers come from profile", flagged.isFlagRegister("vf"));
assert(
  "fallback flag names work without profile tag",
  ArchModel.fromRegisterProfile().isFlagRegister("nf"),
);
assert("gpr is not a flag register", !flagged.isFlagRegister("x8"));
assert(
  "registers sharing a profile offset alias each other",
  flagged.sameRegister("x8", "w8"),
);
assert(
  "an ARM64 W-register write defines its X-register view",
  flagged.registerWriteDefines("w8", "x8"),
);
assert(
  "offset aliasing does not join distinct registers",
  !flagged.sameRegister("x8", "w0"),
);
assert(
  "offset aliasing picks the widest register as canonical",
  flagged.canonicalRegister("w8") === "x8",
);

const x86Views = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "R0", reg: "rax" }],
  reg_info: [
    { name: "rax", size: 64, offset: 0 },
    { name: "eax", size: 32, offset: 0, parent: "rax" },
    { name: "ax", size: 16, offset: 0, parent: "rax" },
    { name: "al", size: 8, offset: 0, parent: "rax" },
  ],
});
assert(
  "an x86 E-register write defines its R-register view",
  x86Views.registerWriteDefines("eax", "rax"),
);
assert(
  "an x86 byte write does not define the full register",
  !x86Views.registerWriteDefines("al", "rax"),
);

const constantRegisters = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "constant_zero", size: 32, offset: -1, type_str: "gpr" },
    { name: "constant_ones", size: 32, offset: -2, type_str: "gpr" },
    { name: "r0", size: 32, offset: 0, type_str: "gpr" },
  ],
});
assert(
  "profile offset identifies hardwired zero independently of register names",
  constantRegisters.isZeroRegister("constant_zero") &&
    !constantRegisters.isZeroRegister("constant_ones") &&
    !constantRegisters.isZeroRegister("r0"),
);

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "F0", reg: "result" }],
    reg_info: [
      { name: "xmm0", type_str: "gpr", size: 64, offset: 0 },
      { name: "low", type_str: "fpu", size: 64, offset: 0 },
      { name: "wide", type_str: "vec128", size: 128, offset: 0 },
    ],
  });
  assert(
    "floating storage comes from bank or role, even under renamed profiles",
    arch.isFloatRegister("low") && arch.isFloatRegister("wide") &&
      arch.isFloatRegister("result") && !arch.isFloatRegister("xmm0") &&
      !arch.isFloatRegister("d0") && !arch.sameRegister("low", "wide"),
  );
}
