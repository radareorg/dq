// Focused tests for architecture-neutral JNI dispatch-table recognition.

import { ArchModel } from "../src/arch/ArchUtils.ts";
import { JNICallResolver } from "../src/analysis/JNICallResolver.ts";
import {
  AssignExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// Deliberately use synthetic register names so the resolver cannot depend on
// ARM64's x0/x8 spellings. Their roles and widths come solely from the profile.
const profile = {
  alias_info: [
    { role_str: "A0", reg: "a0" },
    { role_str: "A1", reg: "a1" },
    { role_str: "R0", reg: "a0" },
    { role_str: "SP", reg: "stack" },
    { role_str: "PC", reg: "program" },
  ],
  reg_info: ["a0", "a1", "t0", "t1", "t2", "stack", "program"].map(
    (name) => ({ name, size: 64 }),
  ),
};

function reg(name: string): RegisterExpression {
  return new RegisterExpression(new IRRegister(name, 64));
}

function assign(
  addr: number,
  dst: string,
  src: RegisterExpression | MemoryExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), src),
  );
}

function copy(addr: number, dst: string, src: string): IRInstruction {
  return assign(addr, dst, reg(src));
}

function load(
  addr: number,
  dst: string,
  base: string,
  offset = 0,
): IRInstruction {
  return assign(
    addr,
    dst,
    new MemoryExpression(
      new IRMemoryRef(new IRRegister(base, 64), offset),
    ),
  );
}

function store(
  addr: number,
  base: string,
  src: string,
  offset = 0,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(new IRRegister(base, 64), offset),
      ),
      reg(src),
    ),
  );
}

function call(addr: number, target: string): IRInstruction {
  return new IRInstruction(addr, addr + 4, IROpcode.Call, [
    new IRRegister(target, 64),
  ]);
}

function resolve(
  insts: IRInstruction[],
  currentFunctionName: string,
  params: Array<{ name: string; type?: TypeInfo }> = [],
): string | undefined {
  const callArgRecovery = new CallArgRecovery(
    undefined,
    ArchModel.fromRegisterProfile(profile),
  );
  return new JNICallResolver({
    currentInsts: insts,
    callArgRecovery,
    currentFunctionName,
    currentFunctionParams: params,
  }).resolve(insts[insts.length - 1]);
}

const envType = new TypeInfo("JNIEnv *", 64, true);
const vmType = new TypeInfo("JavaVM *", 64, true);
const opaquePointer = new TypeInfo("void *", 64, true);

const directEnv = [
  load(0x1000, "t0", "a0"),
  load(0x1004, "t1", "t0", 0x20),
  call(0x1008, "t1"),
];
assert(
  "typed JNIEnv input resolves a direct table call",
  resolve(directEnv, "native_helper", [{ name: "env", type: envType }]) ===
    "JNIEnv.GetVersion",
);

const printed = call(0x1008, "t1");
printed.displayOperands = [{ toString: () => "t1" }];
assert(
  "a printed name cannot establish a JNI call target",
  resolve([...directEnv.slice(0, 2), printed], "native_helper", [{
    name: "env",
    type: envType,
  }]) === undefined,
);

const directVm = [
  load(0x2000, "t0", "a0"),
  load(0x2004, "t1", "t0", 0x30),
  call(0x2008, "t1"),
];
assert(
  "typed JavaVM root disambiguates offset 0x30 as GetEnv",
  resolve(directVm, "native_helper", [{ name: "vm", type: vmType }]) ===
    "JavaVM.GetEnv",
);

assert(
  "ambiguous offset with no JNI type or native context is rejected",
  resolve(directVm, "ordinary_helper", [
    { name: "handle", type: opaquePointer },
  ]) === undefined,
);

const copiedEnv = [
  copy(0x3000, "t2", "a0"),
  load(0x3004, "t0", "t2"),
  load(0x3008, "t1", "t0", 0x538),
  call(0x300c, "t1"),
];
assert(
  "plain copies are traced back to the typed JNIEnv input",
  resolve(copiedEnv, "native_helper", [{ name: "env", type: envType }]) ===
    "JNIEnv.NewStringUTF",
);

const spilledEnv = [
  store(0x3800, "stack", "a0", 16),
  load(0x3804, "t2", "stack", 16),
  load(0x3808, "t0", "t2"),
  load(0x380c, "t1", "t0", 0x538),
  call(0x3810, "t1"),
];
assert(
  "entry JNIEnv spills are traced through stable local storage",
  resolve(spilledEnv, "native_helper", [{ name: "env", type: envType }]) ===
    "JNIEnv.NewStringUTF",
);

const falsePositive = [
  load(0x4000, "t0", "a0"),
  load(0x4004, "t1", "t0", 0x20),
  call(0x4008, "t1"),
];
assert(
  "two generic pointer loads in a non-JNI function are not relabeled",
  resolve(falsePositive, "ordinary_helper", [
    { name: "object", type: opaquePointer },
  ]) === undefined,
);

const onLoadVm = [
  load(0x5000, "t0", "a0"),
  load(0x5004, "t1", "t0", 0x30),
  call(0x5008, "t1"),
];
assert(
  "JNI_OnLoad direct root is a JavaVM table",
  resolve(onLoadVm, "sym.JNI_OnLoad", [
    { name: "vm", type: opaquePointer },
  ]) === "JavaVM.GetEnv",
);

const onLoadEnv = [
  copy(0x5ff4, "a1", "stack"),
  call(0x5ff8, "t1"),
  load(0x5ffc, "t2", "stack"),
  load(0x6000, "t0", "t2"),
  load(0x6004, "t1", "t0", 0x30),
  call(0x6008, "t1"),
];
onLoadEnv[1].callTarget = "JavaVM.GetEnv";
assert(
  "JNI_OnLoad GetEnv output slot is a JNIEnv table",
  resolve(onLoadEnv, "sym.JNI_OnLoad", [
    { name: "vm", type: opaquePointer },
  ]) === "JNIEnv.FindClass",
);

const unrelatedAfterGetEnv = [
  copy(0x6100, "a1", "stack"),
  call(0x6104, "t1"),
  load(0x6108, "t2", "stack", 8),
  load(0x610c, "t0", "t2"),
  load(0x6110, "t1", "t0", 0x30),
  call(0x6114, "t1"),
];
unrelatedAfterGetEnv[1].callTarget = "JavaVM.GetEnv";
assert(
  "a prior GetEnv does not bless a different out slot",
  resolve(unrelatedAfterGetEnv, "sym.JNI_OnLoad", [
    { name: "vm", type: opaquePointer },
  ]) === undefined,
);

const overwrittenGetEnvOutput = [
  copy(0x6200, "a1", "stack"),
  call(0x6204, "t1"),
  store(0x6208, "stack", "a0"),
  load(0x620c, "t2", "stack"),
  load(0x6210, "t0", "t2"),
  load(0x6214, "t1", "t0", 0x30),
  call(0x6218, "t1"),
];
overwrittenGetEnvOutput[1].callTarget = "JavaVM.GetEnv";
assert(
  "an overwritten GetEnv out slot is not treated as JNIEnv",
  resolve(overwrittenGetEnvOutput, "sym.JNI_OnLoad", [
    { name: "vm", type: opaquePointer },
  ]) === undefined,
);

const copiedAcrossCall = [
  copy(0x6800, "t2", "a0"),
  call(0x6804, "t1"),
  load(0x6808, "t0", "t2"),
  load(0x680c, "t1", "t0", 0x20),
  call(0x6810, "t1"),
];
assert(
  "unknown-volatility copies are not trusted across intervening calls",
  resolve(copiedAcrossCall, "native_helper", [
    { name: "env", type: envType },
  ]) === undefined,
);

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "R0", reg: "x0" },
  ],
  reg_info: ["x0", "x8", "x9", "x19"].map((name) => ({
    name,
    size: 64,
  })),
};
const arm64Insts = [
  copy(0x6880, "x19", "x0"),
  call(0x6884, "x9"),
  load(0x6888, "x8", "x19"),
  load(0x688c, "x9", "x8", 0x20),
  call(0x6890, "x9"),
];
const arm64Recovery = new CallArgRecovery(
  undefined,
  ArchModel.fromRegisterProfile(arm64Profile),
);
assert(
  "ABI callee-saved copies remain typed across intervening calls",
  new JNICallResolver({
    currentInsts: arm64Insts,
    callArgRecovery: arm64Recovery,
    currentFunctionName: "native_helper",
    currentFunctionParams: [{ name: "env", type: envType }],
  }).resolve(arm64Insts[arm64Insts.length - 1]) === "JNIEnv.GetVersion",
);

const unrelatedObject = [
  load(0x6900, "t0", "a1"),
  load(0x6904, "t1", "t0", 0x20),
  call(0x6908, "t1"),
];
assert(
  "another parameter's vtable is not blessed by an unrelated JNIEnv type",
  resolve(unrelatedObject, "native_helper", [
    { name: "env", type: envType },
    { name: "object", type: opaquePointer },
  ]) === undefined,
);
assert(
  "Java native context only implies JNIEnv for the first implicit input",
  resolve(unrelatedObject, "sym.Java_pkg_Class_native", [
    { name: "env", type: opaquePointer },
    { name: "object", type: opaquePointer },
  ]) === undefined,
);

const crossedCall = [
  load(0x7000, "t0", "a0"),
  call(0x7004, "t2"),
  load(0x7008, "t1", "t0", 0x20),
  call(0x700c, "t1"),
];
assert(
  "table provenance is not guessed across another call",
  resolve(crossedCall, "sym.Java_pkg_Class_native", [
    { name: "env", type: envType },
  ]) === undefined,
);
