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
assert("canonical register uses parent", arm.canonicalRegister("w1") === "x1");
assert("stack pointer comes from profile", arm.isStackPointer("sp"));
assert("frame pointer aliases come from profile", arm.isFramePointer("x29"));
assert("program counter comes from profile", arm.isProgramCounter("pc"));
assert(
  "pointer size uses canonical register width",
  arm.pointerSizeForRegister("w1") === 8,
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
assert(
  "fallback pointer size comes from register name",
  fallback.pointerSizeForRegister("edi") === 4,
);
