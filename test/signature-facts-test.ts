// test/signature-facts-test.ts
// Function signatures and named types come from r2 facts (afsj/aeafj/tj),
// never from invented int32 defaults.

import { completeSwiftArgs } from "../src/semantics/SwiftSignature.ts";
import { overwritesInputs } from "../src/analysis/RegisterInputs.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// --- CTypeParser: r2 spellings survive, unknown names stay opaque ---------

const intType = typeInfoFromCType("int")!;
assert("int keeps r2 spelling", intType.name === "int" && intType.size === 32);

const charPtr = typeInfoFromCType("const char *")!;
assert(
  "char pointer keeps r2 spelling",
  charPtr.name === "char *" && charPtr.isPointer,
);

const charPtrPtr = typeInfoFromCType("char **")!;
assert("double pointer spelling", charPtrPtr.name === "char **");

const opaque = typeInfoFromCType("FooBar")!;
assert(
  "unknown name stays opaque with unknown size",
  opaque.name === "FooBar" && opaque.size === 0,
);

const resolved = typeInfoFromCType("FooBar", new Map([["FooBar", 128]]))!;
assert(
  "unknown name resolves through the r2 type DB",
  resolved.name === "FooBar" && resolved.size === 128,
);

// --- IRBuilder: signature facts from afsj + aeafj -------------------------

const arm64Profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "A1", reg: "x1" },
    { role_str: "A2", reg: "x2" },
    { role_str: "R0", reg: "x0" },
    { role_str: "SP", reg: "sp" },
    { role_str: "BP", reg: "fp" },
    { role_str: "LR", reg: "lr" },
    { role_str: "PC", reg: "pc" },
  ],
  reg_info: [
    { name: "x0", size: 64, offset: 0, aliases: ["w0"] },
    { name: "w0", size: 32, offset: 0, parent: "x0" },
    { name: "x1", size: 64, offset: 64, aliases: ["w1"] },
    { name: "w1", size: 32, offset: 64, parent: "x1" },
    { name: "x2", size: 64, offset: 128, aliases: ["w2"] },
    { name: "w2", size: 32, offset: 128, parent: "x2" },
    { name: "sp", size: 64, offset: 256 },
    { name: "fp", size: 64, offset: 512, aliases: ["x29"] },
    { name: "lr", size: 64, offset: 576 },
    { name: "pc", size: 64, offset: 1024 },
  ],
};

const esilInputsByAddr = new Map<number, string[]>([
  // mix-like function: x0 and x1 are read before written, lr/sp are not args.
  [0x1000, ["x1", "x0", "lr", "sp", "fp", "w0"]],
]);

const stubR2: any = {
  getFunctionSignature: (_addr: number) => ({
    name: "sym.mix",
    ret: null,
    args: [{ name: "arg1", type: "int64_t", cc: "x0" }],
  }),
  getEsilFunctionAccess: (addr: number) => ({
    I: esilInputsByAddr.get(addr) || [],
  }),
};

const builder: any = new IRBuilder(stubR2);
builder.arch = ArchModel.fromRegisterProfile(arm64Profile);

assert(
  "afsj ret=null leaves the return type unknown",
  builder.returnTypeFromR2({ ret: null }) === undefined,
);
assert(
  "afsj ret=void preserves a declared void return",
  builder.returnTypeFromR2({ ret: "void" })?.name === "void",
);
assert(
  "afsj return type is parsed when known",
  builder.returnTypeFromR2({ ret: "int" })?.name === "int",
);
assert(
  "missing signature yields no return type",
  builder.returnTypeFromR2(null) === undefined,
);

const fn = new IRFunction("sym.mix", 0x1000, undefined);
fn.args.push({ name: "arg1", type: TypeInfo.integer(32) });
builder.mergeSignatureArgTypes(fn, stubR2.getFunctionSignature(0x1000));
assert(
  "afsj arg type overrides the int32 placeholder",
  fn.args[0].type?.name === "int64_t",
);

const jniFn = new IRFunction("jni.overloaded", 0x1764, undefined);
jniFn.args.push(
  { name: "arg1", type: TypeInfo.integer(64), ref: "w3" },
  { name: "env", type: TypeInfo.integer(64), ref: "x0" },
  { name: "recovered_receiver", type: TypeInfo.integer(64), ref: "x1" },
  { name: "arg0", type: TypeInfo.integer(64), ref: "w2" },
  { name: "stale_alias", type: TypeInfo.integer(64), ref: "x3" },
  { name: "observed_extra", type: TypeInfo.integer(64), ref: "x4" },
);
builder.mergeSignatureArgTypes(jniFn, {
  reflowExactSignature: true,
  args: [
    { name: "env", type: "JNIEnv *", cc: "x0" },
    { name: "receiver", type: "jobject", cc: "x1" },
    { name: "arg0", type: "jintArray", cc: "x2" },
    { name: "arg1", type: "jstring", cc: "x3" },
  ],
});
assert(
  "signature merge restores authoritative ABI argument order",
  jniFn.args.slice(0, 4).map((arg) => arg.name).join(",") ===
    "env,receiver,arg0,arg1",
);
assert(
  "signature merge matches width aliases by register storage",
  jniFn.args[2].ref === "x2" &&
    jniFn.args[3].ref === "x3",
);
assert(
  "exact signature drops afvj guesses beyond authoritative arguments",
  jniFn.args.length === 4,
);
assert(
  "JNI references remain pointer-like at target pointer width",
  jniFn.args.slice(0, 4).every((arg) => arg.type?.isPointer) &&
    jniFn.args.slice(0, 4).every((arg) => arg.type?.size === 64),
);
assert(
  "JNI return references remain pointer-like",
  builder.returnTypeFromR2({ ret: "jstring" })?.isPointer === true &&
    builder.returnTypeFromR2({ ret: "jstring" })?.size === 64,
);
assert(
  "authoritative void return is preserved",
  builder.returnTypeFromR2({
    ret: "void",
    reflowExactSignature: true,
  })?.name === "void",
);

builder.extendArgsFromEsilInputs(fn, 0x1000);
assert(
  "aeafj input registers extend the parameter list",
  fn.args.length === 2 && fn.args[1].name === "arg2",
);
assert(
  "appended parameter is typed by register width",
  fn.args[1].type?.size === 64,
);

for (const language of ["c", "json"]) {
  const c: any = new IRBuilder(stubR2, language);
  c.arch = builder.arch;
  const sparse = new IRFunction("sparse", 0x1000);
  const known = TypeInfo.integer(32, false);
  sparse.args.push({ name: "arg1", ref: "w1", type: known });
  c.extendArgsFromEsilInputs(sparse, sparse.addr);
  assert(
    "a sparse inferred argument keeps its own slot and type",
    sparse.args.length === 2 && sparse.args[0].ref === "x0" &&
      sparse.args[0].name === "arg1" && sparse.args[1].ref === "w1" &&
      sparse.args[1].name === "arg2" && sparse.args[1].type === known,
  );
  const named = new IRFunction("named", 0x1000);
  named.args.push({ name: "length", ref: "w1", type: known });
  c.extendArgsFromEsilInputs(named, named.addr);
  assert(
    "do not duplicate or rename an explicitly located parameter",
    named.args.length === 1 && named.args[0].name === "length",
  );
}
// Frame registers among the inputs never become parameters.
const leaf = new IRFunction("sym.leaf", 0x2000, undefined);
esilInputsByAddr.set(0x2000, ["lr", "sp", "fp"]);
builder.extendArgsFromEsilInputs(leaf, 0x2000);
assert(
  "frame-register inputs do not create parameters",
  leaf.args.length === 0,
);

stubR2.getEsilFunctionAccess = () => ({
  I: ["x0", "x1"],
  R: ["x0", "x1"],
  N: ["x1"],
});
const unknownInput = new IRFunction("unknown_input", 0x3000);
builder.extendArgsFromEsilInputs(unknownInput, 0x3000);
assert(
  "unknown ESIL values still count as observed parameter reads",
  unknownInput.args.length === 2,
);
stubR2.getEsilFunctionAccess = () => ({
  I: ["x0", "x1"],
  R: ["x0"],
  N: ["x1"],
});
const phantomInput = new IRFunction("phantom_input", 0x4000);
builder.extendArgsFromEsilInputs(phantomInput, 0x4000);
assert(
  "noise without an observed read does not invent a parameter",
  phantomInput.args.length === 1,
);

{
  const leafBuilder: any = new IRBuilder({
    ...stubR2,
    getEsilFunctionAccess: () => ({
      I: ["edi", "esi", "edx", "ecx"],
      R: ["edi", "esi", "edx", "ecx"],
      W: ["rdx", "rcx"],
    }),
  }, "c");
  const args = ["rdi", "rsi", "rdx", "rcx"];
  const profile = (scratch: string) =>
    ArchModel.fromRegisterProfile({
      alias_info: args.map((reg, i) => ({ role_str: "A" + i, reg })),
      reg_info: [...args, scratch].flatMap((reg, i) => [
        { name: reg, size: 64, offset: 64 * i, type_str: "gpr" },
        {
          name: "e" + reg.slice(1),
          size: 32,
          offset: 64 * i,
          type_str: "gpr",
          parent: reg,
        },
      ]),
    });
  leafBuilder.arch = profile("rax");
  const count = (first: string, scratch = "rax", landing?: string) => {
    const leaf = new IRFunction("test", 0x4010);
    leaf.args = args.slice(0, 2).map((ref, i) => ({
      name: "arg" + (i + 1),
      ref,
      type: TypeInfo.integer(32),
    }));
    const ops = [
      first,
      "edi,rdx,=",
      "esi,rcx,=",
      `ecx,edx,+,${scratch},=`,
      "8,rsp,+=",
    ]
      .map((esil, i) => ({
        esil,
        addr: leaf.addr + i,
        type: i === 4 ? "ret" : i === 0 && landing ? "null" : "mov",
        mnemonic: i === 0 ? landing : undefined,
      }));
    leafBuilder.extendArgsFromEsilInputs(leaf, leaf.addr, {
      blocks: [{ addr: leaf.addr, ops, succs: [] }],
    });
    return leaf.args.length;
  };
  assert(
    "reads after full-width writes do not add arguments",
    count("0,rax,=") === 2,
  );
  assert(
    "a real entry read keeps its positional slot",
    count("ecx,rax,=") === 4,
  );
  assert("missing ESIL keeps unverified arguments", count("") === 4);
  assert(
    "CET landing pads do not read future scratch registers",
    count("", "rax", "endbr64") === 2 && count("", "rax", "endbr32") === 2,
  );
  assert(
    "an unknown instruction can still read any entry register",
    count("", "rax", "unknown") === 4,
  );
  assert(
    "never discard explicit entry reads",
    count("ecx,rax,=", "rax", "endbr64") === 4,
  );
  assert(
    "partial lifts cannot disprove a parameter",
    count("1,rax,=,=[*]") === 4,
  );
  {
    // xor edx, edx in one arm and a loop: the full name appears in I without
    // an entry read, and the proof must hold on every path.
    leafBuilder.r2.getEsilFunctionAccess = () => ({
      I: ["edi", "esi", "rdx", "edx", "ecx"],
      R: ["edi", "esi", "rdx", "edx", "ecx"],
      W: ["rdx", "rcx"],
    });
    const branches = (arm: string) => {
      const fn = new IRFunction("loop", 0x4010);
      fn.args = args.slice(0, 2).map((ref, i) => ({
        name: "arg" + (i + 1),
        ref,
        type: TypeInfo.integer(32),
      }));
      const op = (addr: number, esil: string) => ({ addr, esil, type: "mov" });
      leafBuilder.extendArgsFromEsilInputs(fn, fn.addr, {
        blocks: [
          {
            addr: 0x4010,
            ops: [op(0x4010, "esi,rcx,=")],
            succs: [0x4020, 0x4030],
          },
          { addr: 0x4020, ops: [op(0x4020, arm)], succs: [0x4030] },
          {
            addr: 0x4030,
            ops: [
              op(0x4030, "edx,rdx,^,0xffffffff,&,rdx,="),
              op(0x4031, "edx,ecx,+,rcx,="),
            ],
            succs: [0x4030],
          },
        ],
      });
      return fn.args.length;
    };
    assert(
      "scratch registers written on every path are not parameters",
      branches("0,rax,=") === 2,
    );
    assert(
      "a read in one arm keeps the parameter",
      branches("edx,rax,=") === 3,
    );
    assert(
      "an unlifted arm keeps the reported inputs",
      branches("1,rax,=,=[*]") === 3,
    );
  }
  leafBuilder.arch = profile("temp");
  assert(
    "the proof does not depend on a particular scratch register",
    count("0,temp,=", "temp") === 2,
  );
}

const swiftBuilder: any = new IRBuilder(stubR2, "swift");
swiftBuilder.arch = builder.arch;
stubR2.getEsilFunctionAccess = () => ({
  I: ["x0", "x1", "d0"],
  W: ["d0", "d2"],
});
const mixed = new IRFunction("mixed", 0x5000);
mixed.args = ["x0", "d0", "d2", "x21"].map((ref, i) => ({
  ref,
  name: i === 3 ? "error" : "arg" + (i + 1),
  type: TypeInfo.integer(64),
}));
mixed.callingConvention = {
  name: "swift",
  args: ["x0", "x1"],
  ret: "x0",
  error: "x21",
};
swiftBuilder.extendArgsFromEsilInputs(mixed, mixed.addr);
completeSwiftArgs(
  mixed,
  undefined,
  null,
  ArchModel.fromRegisterProfile(arm64Profile),
  stubR2,
);
assert(
  "Swift inputs exclude scratch registers and include missing integer slots",
  mixed.args.map((a) => a.ref).join() === "x0,d0,x1",
);
const wide = new IRFunction("wide", 0x6000);
wide.args.push({ ref: "x0", name: "value", type: new TypeInfo("String", 128) });
swiftBuilder.extendArgsFromEsilInputs(wide, wide.addr);
assert(
  "typed multiword Swift inputs occupy both slots",
  wide.args.length === 1,
);

{
  const arch = ArchModel.fromRegisterProfile(arm64Profile);
  const load = (addr: number, dst: string, base: string) => ({
    addr,
    size: 4,
    opcode: "ldr " + dst + ", [" + base + "]",
    type: "load",
    regs_read: [base],
    regs_write: [dst],
    opex: { operands: [{ type: "reg", value: dst }, { type: "mem", base }] },
  });
  const a = load(4, "x2", "sp");
  const b = load(8, "x1", "x2");
  const discarded = (ops: typeof a[]) =>
    overwritesInputs(arch, 4, ops, ["x1", "x2"]);
  assert(
    "a register reused after its full overwrite is no longer an input",
    discarded([a, b]),
  );
  assert(
    "a narrow incoming read prevents trimming",
    !discarded([load(4, "x2", "w1"), b]),
  );
  assert("an unknown prefix cannot prove a discard", !discarded([b]));
  assert("all candidate registers need definite writes", !discarded([a]));
  assert(
    "a predicated write cannot prove a discard",
    !discarded([Object.assign({}, a, { cond: "ne" }), b]),
  );
  assert(
    "retain inputs when operand and register-read metadata disagree",
    !discarded([{ ...load(4, "x2", "x1"), regs_read: [] }, b]),
  );
}

function forwarding(setup = "", direct = true, read = true) {
  const profile = ArchModel.fromRegisterProfile({
    reg_info: ["rdi", "rsi", "rax", "rsp"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
      type_str: "gpr",
    })),
    alias_info: ["A0", "A1", "R0", "SP"].map((role_str, i) => ({
      role_str,
      reg: ["rdi", "rsi", "rax", "rsp"][i],
    })),
  });
  const client: any = {
    getEsilFunctionAccess: () => ({ I: ["rsi"], W: ["rdi"] }),
    getFunctionAt: () => ({ callconv: "amd64" }),
    getFunctionSignature: () => ({ args: [{ cc: "rdi" }, { cc: "rsi" }] }),
    getFunctionCFG: () => ({
      blocks: [
        {
          addr: 32,
          jump: 40,
          ops: [{ addr: 32, type: "jmp", jump: 40, esil: "40,rip,=" }],
        },
        {
          addr: 40,
          ops: [{
            addr: 40,
            type: "mov",
            esil: read ? "rdi,rax,=" : "1,rax,=",
          }],
        },
      ],
    }),
  };
  const b: any = new IRBuilder(client, "c");
  b.arch = profile;
  const wrapper = new IRFunction("wrapper", 16);
  wrapper.args.push({ name: "arg1", ref: "rsi", type: TypeInfo.integer(32) });
  const cfg = {
    blocks: [{
      addr: 16,
      succs: [],
      ops: [
        { addr: 16, type: "mov", esil: "rsi,rax,=" },
        ...(setup ? [{ addr: 17, type: "mov", esil: setup }] : []),
        { addr: 18, type: direct ? "call" : "ucall", jump: 32 },
      ],
    }],
  };
  b.extendArgsFromEsilInputs(wrapper, 16, cfg, undefined, "amd64");
  return wrapper.args.map((a) => a.ref).join(",");
}
assert(
  "a forwarded register read across a callee block boundary fills the gap",
  forwarding() === "rdi,rsi",
);
assert(
  "a locally defined actual is not an entry parameter",
  forwarding("4,rdi,=") === "rsi",
);
assert(
  "a callee signature alone does not prove forwarding",
  forwarding("", true, false) === "rsi",
);
assert(
  "an indirect call cannot prove forwarding",
  forwarding("", false) === "rsi",
);
