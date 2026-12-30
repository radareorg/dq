import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { recoverScalarFloat } from "../src/semantics/ScalarFloat.ts";

function host(flags: string, arch = "arm") {
  return new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd: (command) =>
        command === "ij"
          ? JSON.stringify({
            bin: { arch, bintype: "elf", class: "ELF32", flags },
          })
          : "[]",
    }),
  );
}
const hard = host("0x5000400");
if (!hard.usesArmHardFloat() || host("0x5000400", "mips").usesArmHardFloat()) {
  throw Error("wrong ELF ABI");
}
function leaf(steps: [string, string][]) {
  const fn = new IRFunction("example", 0x1000);
  fn.returnRegister = "r0";
  const block = fn.createBlock(fn.addr);
  const parser = new EsilParser();
  let addr = fn.addr;
  for (const [op, esil] of steps) {
    const value = parser.liftAll(esil).effects;
    if (value.length !== 1) throw Error(esil);
    block.addInstruction(
      new IRInstruction(
        addr,
        addr + 4,
        IROpcode.Invalid,
        [],
        value[0],
        undefined,
        op,
      ),
    );
    addr += 4;
  }
  block.addInstruction(
    new IRInstruction(
      addr,
      addr + 2,
      IROpcode.Ret,
      [new IRRegister("lr", 32)],
      undefined,
      undefined,
      "bx",
    ),
  );
  return fn;
}
const add: [string, string] = [
  "vaddf32",
  "32,DUP,s1,F2D,32,s0,F2D,F+,D2F,s0,=",
];
for (const cc of ["arm16", "arm32"]) {
  const fn = leaf([add, ["vmovf32", "0x3fc00000,s7,="], [
    "vmulf32",
    "32,DUP,s7,F2D,32,s0,F2D,F*,D2F,s0,=",
  ]]);
  recoverScalarFloat(fn, cc, false, hard);
  const src = fn.entryBlock.instructions.map((i) =>
    (i.expr as AssignExpression)?.src
  );
  if (
    fn.returnRegister !== "s0" || fn.returnType?.name !== "float" ||
    fn.args.map((a) => a.ref).join() !== "s0,s1" ||
    !(src[0] instanceof BinaryOpExpression) || !src[0].floating ||
    !(src[1] instanceof ConstantExpression) || src[1].constant.value !== 1.5
  ) throw Error(cc);
  const wide = leaf([["vdivf64", "d1,d0,F/,d0,="]]);
  recoverScalarFloat(wide, cc, false, hard);
  if (
    wide.returnRegister !== "d0" || wide.returnType?.name !== "double" ||
    wide.args.length !== 2
  ) throw Error("double " + cc);
}
for (const flags of ["0x5000200", "0x5000600", "0x5000000", "0x400", "bad"]) {
  const fn = leaf([add]);
  recoverScalarFloat(fn, "arm16", false, host(flags));
  if (fn.returnRegister !== "r0" || fn.args.length) throw Error(flags);
}
for (const mode of ["saved", "mixed", "gap", "indirect", "exact", "effects"]) {
  const fn = leaf([add]);
  const body = fn.entryBlock.instructions;
  if (mode === "saved" || mode === "mixed") {
    body.unshift(
      leaf([mode === "saved" ? ["vmovf32", "1,s16,="] : ["vmovf64", "1,d2,="]])
        .entryBlock.instructions[0],
    );
  }
  if (mode === "gap") {
    body[0] =
      leaf([["vaddf32", "32,DUP,s2,F2D,32,s0,F2D,F+,D2F,s0,="]]).entryBlock
        .instructions[0];
  }
  if (mode === "indirect") body[1].operands = [new IRRegister("r3", 32)];
  if (mode === "exact") fn.returnType = TypeInfo.integer(32);
  if (mode === "effects") body[0].exprs = [body[0].expr!, body[0].expr!];
  const old = body[0].expr;
  recoverScalarFloat(fn, "arm16", mode === "exact", hard);
  if (fn.returnRegister !== "r0" || fn.args.length || old !== body[0].expr) {
    throw Error(mode);
  }
}

for (const storage of ["s0", "r0"]) {
  const fn = leaf([add, ["vmovf32", "s0,s4,="]]);
  const call = new IRInstruction(0x1002, 0x1004, IROpcode.Call);
  call.callStorage = { argumentRegisters: [storage], returnRegister: storage };
  fn.entryBlock.instructions.splice(1, 0, call);
  recoverScalarFloat(fn, "arm16", false, hard);
  if ((storage === "r0") !== !!fn.diagnostics[0]?.includes("s0 at 0x1002")) {
    throw Error("missing or spurious VFP diagnostic");
  }
}
