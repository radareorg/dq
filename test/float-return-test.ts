// An AArch64 function without a prototype that leaves its result in d0/s0
// returns a floating value, not the untouched x0.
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
import { recoverFloatReturn } from "../src/semantics/FloatReturn.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const reg = (name: string, bits = 64) =>
  new RegisterExpression(new IRRegister(name, bits));
const write = (addr: number, dst: string, bits = 64) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Mov,
    [],
    new AssignExpression(
      reg(dst, bits),
      new ConstantExpression(new IRConstant(1, bits)),
    ),
  );
const ret = (addr: number) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Ret,
    [],
    undefined,
    undefined,
    "ret",
  );

function fn(writes: [string, number][], returnType?: TypeInfo) {
  const f = new IRFunction("f", 0x1000, returnType);
  writes.forEach(([name, bits], i) =>
    f.addInstruction(write(0x1000 + i * 4, name, bits), 0x1000)
  );
  f.addInstruction(ret(0x1000 + writes.length * 4), 0x1000);
  f.returnRegister = "x0";
  return f;
}

const double = fn([["d0", 64]], TypeInfo.integer(64));
recoverFloatReturn(double, "arm64", false);
assert(
  "a d0 result replaces a guessed integer return",
  double.returnRegister === "d0" && double.returnType?.name === "double",
);

const single = fn([["s0", 32]]);
recoverFloatReturn(single, "arm64", false);
assert(
  "an s0 result is a float return",
  single.returnRegister === "s0" && single.returnType?.name === "float",
);

const integer = fn([["d0", 64], ["x0", 64]]);
recoverFloatReturn(integer, "arm64", false);
assert(
  "a function writing x0 keeps its integer return",
  integer.returnRegister === "x0",
);

const exact = fn([["d0", 64]], TypeInfo.integer(64));
recoverFloatReturn(exact, "arm64", true);
assert("an exact prototype is kept", exact.returnRegister === "x0");

const other = fn([["d0", 64]]);
recoverFloatReturn(other, "amd64", false);
assert("only AArch64 is considered", other.returnRegister === "x0");
console.log("float-return: all assertions passed");
