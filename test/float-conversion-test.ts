// ESIL int<->float conversions (scvtf, ucvtf, fcvtzs, fcvtzu) and rounding
// ops must render as casts and libm calls, not as `__reflow_esil_*` helpers.
import { CallExpr, CastExpr } from "../src/ast/HighLevelAST.ts";
import { AssignExpression } from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const parser = new EsilParser(
  new Map([["x0", 64], ["w0", 32], ["d0", 64], ["s0", 32]]),
);
const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
function source(esil: string) {
  const lift = parser.liftAll(esil);
  const assign = lift.effects.find((effect) =>
    effect instanceof AssignExpression
  ) as AssignExpression;
  return mapper.mapExpr(assign.src);
}
const text = (node: any) => node.toString();

// scvtf d0, x0: D2F(I2D(sext(x0, 64)), 64)
const scvtf = source("64,64,x0,~,I2D,D2F,d0,=,0,v0h,=");
assert(
  "scvtf is a cast to double of the signed source",
  scvtf instanceof CallExpr && scvtf.args[0] instanceof CastExpr &&
    text(scvtf.args[0]) === "(double)(int64_t)x0" &&
    !/i2d/.test(text(scvtf)),
);
const scvtf32 = source("32,32,w0,~,I2D,D2F,s0,=");
assert(
  "scvtf s0, w0 casts the 32-bit signed source",
  /\(double\)\(int32_t\)w0/.test(text(scvtf32)),
);
const ucvtf = source("64,x0,U2D,D2F,d0,=,0,v0h,=");
assert(
  "ucvtf is a cast to double of the unsigned source",
  /\(double\)\(uint64_t\)x0/.test(text(ucvtf)) && !/U2D/.test(text(ucvtf)),
);
const fcvtzs = source("32,s0,F2D,32,D2IS,w0,=,w0,x0,=");
assert(
  "fcvtzs w0, s0 is an int32 cast",
  fcvtzs instanceof CastExpr && fcvtzs.toType.name === "int32_t",
);
const fcvtzu = source("64,d0,F2D,64,D2US,x0,=");
assert(
  "fcvtzu x0, d0 is a uint64 cast",
  fcvtzu instanceof CastExpr && fcvtzu.toType.name === "uint64_t",
);
const round = source("64,64,d0,F2D,ROUND,D2F,d0,=");
assert(
  "ROUND is a libm call",
  /\bround\(/.test(text(round)) && !/ROUND/.test(text(round)),
);
const parser64 = new EsilParser(
  new Map([["d0", 64], ["d1", 64], ["d2", 64], ["d3", 64]]),
);
const fmsub = parser64.liftAll(
  "64,DUP,d3,F2D,64,d2,F2D,64,d1,F2D,-F,F*+,D2F,d0,=,0,v0h,=",
);
assert(
  "fmsub lifts F*+ and -F as d3 + (-d1 * d2)",
  fmsub.complete &&
    /\(\(\(-F2D\(d1, 64\)\) F\* F2D\(d2, 64\)\) F\+ F2D\(d3, 64\)\)/.test(
      fmsub.effects[0].toString(),
    ),
);
console.log("float-conversion: all assertions passed");
