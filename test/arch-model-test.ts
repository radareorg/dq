// test/arch-model-test.ts
// Focused tests for register-profile backed architecture facts.

import { ArchModel } from "../src/arch/ArchUtils.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "R0", reg: "x0" },
    { role_str: "R1", reg: "x1" },
    { role_str: "SP", reg: "sp" },
    { role_str: "BP", reg: "fp" },
    { role_str: "PC", reg: "pc" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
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
  "scalar call results use only the primary return register",
  arm.isPrimaryReturnRegister("w0") && !arm.isPrimaryReturnRegister("w1"),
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
  "offset aliasing does not join distinct registers",
  !flagged.sameRegister("x8", "w0"),
);
assert(
  "offset aliasing picks the widest register as canonical",
  flagged.canonicalRegister("w8") === "x8",
);
