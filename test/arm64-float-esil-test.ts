// radare2 leaves AArch64 fsqrt/fminnm/fmaxnm without ESIL; an empty string
// would read as a no-op and drop the result, so r2dq spells them itself.
import { arm64ScalarFloatEsil } from "../src/semantics/Arm64FloatEsil.ts";
import { EsilParser } from "../src/r2/esil.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const op = (mnemonic: string, ...regs: string[]) => ({
  addr: 0x1000,
  mnemonic,
  esil: "",
  opex: { operands: regs.map((value) => ({ type: "reg", value })) },
});
const parser = new EsilParser(
  new Map([["d0", 64], ["d1", 64], ["d2", 64], ["s0", 32], ["s1", 32]]),
);
const lift = (esil?: string) => {
  const result = parser.liftAll(esil ?? "");
  return result.complete ? result.effects.map(String).join("; ") : "";
};

assert(
  "fsqrt d0, d1 becomes SQRT",
  /^d0 = D2F\(SQRT\(F2D\(d1, 64\)\), 64\)$/.test(
    lift(arm64ScalarFloatEsil(op("fsqrt", "d0", "d1"))),
  ),
);
assert(
  "fsqrt s0, s1 keeps single precision",
  /F2D\(s1, 32\)/.test(lift(arm64ScalarFloatEsil(op("fsqrt", "s0", "s1")))),
);
assert(
  "fminnm selects the smaller operand",
  /d0 = \(\(F2D\(d1, 64\) F< F2D\(d2, 64\)\) \? d1 : d2\)/.test(
    lift(arm64ScalarFloatEsil(op("fminnm", "d0", "d1", "d2"))),
  ),
);
assert(
  "fmaxnm selects the larger operand",
  /\(!\(F2D\(d1, 64\) F< F2D\(d2, 64\)\)\) \? d1 : d2/.test(
    lift(arm64ScalarFloatEsil(op("fmaxnm", "d0", "d1", "d2"))),
  ),
);
assert(
  "instructions with ESIL and vector forms are left alone",
  arm64ScalarFloatEsil({ ...op("fsqrt", "d0", "d1"), esil: "d1,d0,=" }) ===
      undefined &&
    arm64ScalarFloatEsil(op("fsqrt", "v0", "v1")) === undefined &&
    arm64ScalarFloatEsil(op("fminnm", "d0", "s1", "d2")) === undefined,
);
console.log("arm64-float-esil: all assertions passed");
