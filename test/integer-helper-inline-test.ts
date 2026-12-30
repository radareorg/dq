// Machine bit-vector helpers that C can express directly stay inline:
// sign-extension of a constant width renders as casts, an unsigned modulo by
// a power-of-two constant renders as a bitmask, and `x & (2^k - 1)` bounds a
// shift count so the shift needs no helper call.
import { GlobalConfig } from "../src/utils/Config.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";

GlobalConfig.set("casts", true);

function assert(name: string, ok: boolean, code?: string): void {
  if (!ok) throw new Error(`FAIL ${name}${code ? `\n${code}` : ""}`);
  console.log(`PASS ${name}`);
}

const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});

const gen = (expr: any): string =>
  new CCodeGenerator().generateExpression(mapper.mapExpr(expr), 0);

const reg = (name: string, bits: number) =>
  new RegisterExpression(new IRRegister(name, bits));
const konst = (value: number, size: number) =>
  new ConstantExpression(new IRConstant(value, size));

// sxtw: sign-extend a 32-bit register to 64 bits.
const sext = new BinaryOpExpression(
  "signext",
  reg("w9", 32),
  konst(32, 64),
  integerSemantics(64, false, 32),
);
const sextCode = gen(sext);
assert(
  "signext of a constant width renders as casts, not a helper",
  !sextCode.includes("reflow_sext") &&
    sextCode.includes("(int32_t)") && sextCode.includes("(uint64_t)"),
  sextCode,
);

// Unsigned modulo by 64 becomes `& 63`.
const mod = new BinaryOpExpression(
  "%",
  reg("x25", 64),
  konst(64, 64),
  integerSemantics(64),
);
const modCode = gen(mod);
assert(
  "unsigned modulo by a power of two renders as a bitmask",
  !modCode.includes("reflow_mod") &&
    (/& 63/.test(modCode) || /& 0x3f/.test(modCode)),
  modCode,
);

// A shift whose count is masked with 63 stays inline.
const masked = new BinaryOpExpression(
  "%",
  reg("x25", 64),
  konst(64, 64),
  integerSemantics(64),
);
const shift = new BinaryOpExpression(
  "<<",
  reg("w15", 32),
  masked,
  integerSemantics(64),
);
const shiftCode = gen(shift);
assert(
  "shift by a mask-bounded count renders inline",
  !shiftCode.includes("reflow_shl") && shiftCode.includes("<<"),
  shiftCode,
);

// A representable positive divisor needs no zero guard.
const oddMod = new BinaryOpExpression(
  "%",
  reg("x25", 64),
  konst(10, 64),
  integerSemantics(64),
);
const oddCode = gen(oddMod);
assert(
  "modulo by ten renders directly",
  oddCode.includes("% 10") && !oddCode.includes("reflow_mod64"),
  oddCode,
);

for (
  const [operator, divisor] of [["/", 0], ["%", 256], ["~/", -1], [
    "~%",
    128,
  ]] as const
) {
  const code = gen(
    new BinaryOpExpression(
      operator,
      reg("value", 8),
      konst(divisor, 64),
      integerSemantics(8, operator.startsWith("~")),
    ),
  );
  assert(
    "preserve helper for " + operator + " " + divisor,
    code.includes("reflow_"),
    code,
  );
}

for (const casts of [true, false]) {
  GlobalConfig.set("casts", casts);
  for (const bits of [8, 16, 32, 64]) {
    for (const op of ["<<", ">>"]) {
      const code = gen(
        new BinaryOpExpression(
          op,
          reg("value", bits),
          konst(bits - 1, 64),
          integerSemantics(bits),
        ),
      );
      assert(
        `logical ${op} uses unsigned ${bits}-bit input with casts=${casts}`,
        code.includes(`(uint${bits}_t)value`) &&
          (bits >= 32 || code.startsWith(`(uint${bits}_t)(`)),
        code,
      );
    }
  }
}
