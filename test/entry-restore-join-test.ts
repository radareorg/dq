// A register saved around a call and restored on one arm of a branch still
// holds its entry value at the join: `x21 = x0; call(); x0 = x21` restores
// the parameter, the other arm never touches x0, so the join reads the
// parameter rather than an uninitialized register.
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import {
  AssignExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { csharpTakesOneGeneralRegister } from "../src/semantics/CSharpTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "x0" }],
  reg_info: ["x0", "x1", "x8", "x19", "x20", "x21"].map((name, index) => ({
    name,
    size: 64,
    offset: index * 64,
    type_str: "gpr",
  })),
});
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 64));
const copy = (addr: number, dst: string, src: string) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), reg(src)),
  );
const call = (addr: number) => new IRInstruction(addr, addr + 4, IROpcode.Call);

function analyze(restore: boolean) {
  const fn = new IRFunction("entry_restore_join", 0x1000);
  const entry = fn.createBlock(0x1000);
  const body = fn.createBlock(0x1010);
  const join = fn.createBlock(0x1020);
  entry.addSuccessor(body);
  entry.addSuccessor(join);
  body.addSuccessor(join);
  entry.instructions.push(copy(0x1000, "x20", "x8"));
  body.instructions.push(
    copy(0x1010, "x21", "x0"),
    copy(0x1014, "x0", "x20"),
    call(0x1018),
  );
  if (restore) body.instructions.push(copy(0x101c, "x0", "x21"));
  join.instructions.push(call(0x1020));
  return new ReachingDefsPass(arch).analyze(fn).get(0x1020)!;
}

const restored = analyze(true).regs.get("x0");
assert(
  "a register restored to its entry value agrees with the untouched path",
  restored instanceof RegisterExpression && restored.register.name === "x0" &&
    restored.register.entry === true,
);

const clobbered = analyze(false).regs;
assert(
  "a call clobber on one arm still kills the entry value at the join",
  !(clobbered.get("x0") instanceof RegisterExpression &&
    (clobbered.get("x0") as RegisterExpression).register.entry),
);

// IL2CPP compiles managed parameters to native ABI registers; only types
// that provably take one general-purpose register may be placed there.
for (
  const type of ["string", "System.String", "int", "bool", "object", "int[]"]
) {
  assert(`${type} takes one GPR`, csharpTakesOneGeneralRegister({ type }));
}
for (const type of ["float", "double", "UnityEngine.Vector3", "decimal"]) {
  assert(
    `${type} is not placed in a GPR`,
    !csharpTakesOneGeneralRegister({ type }),
  );
}
assert(
  "by-ref value types pass a pointer",
  csharpTakesOneGeneralRegister({ type: "UnityEngine.Vector3", byRef: true }),
);

import { visitEntryReads } from "../src/analysis/EntryRegisters.ts";
{
  const fn = new IRFunction("capture", 0x1000);
  const first = fn.createBlock(0x1000),
    other = fn.createBlock(0x1010),
    join = fn.createBlock(0x1020);
  first.addSuccessor(other);
  first.addSuccessor(join);
  other.addSuccessor(join);
  first.instructions.push(copy(0x1000, "x19", "x0"), copy(0x1004, "x0", "x1"));
  join.instructions.push(call(0x1020));
  const reaches = () =>
    visitEntryReads(fn, arch, ["x0"], undefined, true).get(0x1020)?.has("x19");
  assert("saved receiver reaches a join through both arms", !!reaches());
  other.instructions.push(copy(0x1010, "x19", "x1"));
  assert("one overwrite invalidates a saved receiver", !reaches());
}
