import { ArchModel } from "../src/arch/ArchUtils.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { recoverGnuErrorExits } from "../src/semantics/GnuError.ts";
function check(message: string, ok: boolean) {
  if (!ok) throw Error(message);
  console.log("PASS " + message);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [
    { name: "rdi", size: 64, offset: 0 },
    { name: "edi", size: 32, offset: 0, parent: "rdi" },
    { name: "dil", size: 8, offset: 0, parent: "rdi" },
  ],
});
const summary = {
  address: 4096,
  name: "sym.imp.error",
  attributes: functionAttributes(),
  variadic: true,
  doesNotReturn: false,
};
function assign(reg: string, n: number) {
  return new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, arch.registerBitWidth(reg)!)),
      new ConstantExpression(new IRConstant(n, 64)),
    ),
  );
}
function example(status: number, extra?: IRInstruction) {
  const fn = new IRFunction("example", 0);
  fn.addInstruction(assign("edi", status), 0);
  if (extra) fn.addInstruction(extra, 0);
  const call = new IRInstruction(8, 12, IROpcode.Call);
  call.callStorage = { argumentRegisters: ["rdi"] };
  call.callSummary = summary;
  call.opType = "call";
  call.jump = call.callTargetAddr = summary.address;
  fn.addInstruction(call, 0);
  return { fn, call };
}
const host = { isGnuLibcImport: () => true };
for (const n of [0, 1, -1, 2 ** 32, 2 ** 32 + 1]) {
  const { fn, call } = example(n);
  recoverGnuErrorExits(fn, arch, host);
  const fatal = (n | 0) !== 0;
  check(
    "int status " + n,
    call.callSummary?.doesNotReturn === fatal &&
      fn.attributes.noreturn === fatal && !!fn.returnType === fatal &&
      !summary.doesNotReturn,
  );
}
for (
  const extra of [
    assign("dil", 0),
    new IRInstruction(4, 8, IROpcode.Call),
    new IRInstruction(4, 8, IROpcode.Cmov),
  ]
) {
  const { fn, call } = example(2, extra);
  recoverGnuErrorExits(fn, arch, host);
  check(
    "ambiguous status after " + extra.opcode,
    !call.callSummary?.doesNotReturn,
  );
}
{
  const { fn, call } = example(3);
  call.callSummary = { ...summary, name: "sym.imp.error_at_line" };
  fn.addInstruction(new IRInstruction(32, 36, IROpcode.Ret), 32);
  recoverGnuErrorExits(fn, arch, host);
  check(
    "a separate return keeps the function returning",
    !!call.callSummary.doesNotReturn && !fn.attributes.noreturn &&
      !fn.returnType,
  );
}
{
  const { fn, call } = example(2);
  const type = fn.returnType = new TypeInfo("int", 32);
  recoverGnuErrorExits(fn, arch, host);
  check(
    "preserve explicit return type",
    !!call.callSummary?.doesNotReturn && fn.returnType === type,
  );
}
for (const lib of ["libc.so.6", "other.so"]) {
  const data: Record<string, unknown> = {
    ij: { bin: { bintype: "elf", endian: "little" } },
    iij: [{ type: "FUNC", name: "error", plt: 4096, ordinal: 9 }],
    iSj: [{ type: "GNU_VERSYM", vaddr: 256, size: 24 }],
    "pxj 2 @ 0x112": [3, 0],
    iVj: [{
      verneed: [{
        entries: [{
          file_name: "libc.so.6",
          vernaux: [{ version: 2, name: "GLIBC_2.34" }],
        }, { file_name: lib, vernaux: [{ version: 3, name: "GLIBC_2.2.5" }] }],
      }],
    }],
  };
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd: (cmd) => JSON.stringify(data[cmd] ?? []),
    }),
  );
  const { fn, call } = example(2);
  recoverGnuErrorExits(fn, arch, client);
  check(
    "resolve the PLT slot and symbol version from " + lib,
    call.callSummary?.doesNotReturn === (lib === "libc.so.6") &&
      !client.isGnuLibcImport(4097, "error"),
  );
}
