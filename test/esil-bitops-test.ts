import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { foldIntegerExpression } from "../src/ir/ConstantFolding.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";

const arch = ArchModel.fromRegisterProfile();
const parser = new EsilParser(new Map([["a", 32], ["b", 32]]));
for (
  const [esil, expected] of [
    ["0,POPCNT", 0],
    ["-1,POPCNT", 64],
    ["0x8000000000000000,POPCNT", 1],
    ["0xffffffff,0x10000000f,&,POPCNT", 4],
    ["8,0x100,CLZ", 8],
    ["8,1,CLZ", 7],
    ["64,0x8000000000000000,CLZ", 0],
    ["65,0,CLZ", 64],
    ["0,0,CLZ", 0],
    ["-1,-1,L*,POP", 0xfffffffffffffffen],
    ["-1,-1,L*", 1],
    ["0x100000000,0x100000000,L*,!", 1],
    ["0,1,~", 0],
    ["1,1,~", -1],
    ["8,0x181,~", -127],
    ["32,0xffffffff,~", -1],
    ["64,0x8000000000000001,~", -0x7fffffffffffffffn],
    ["65,0x8000000000000001,~", -0x7fffffffffffffffn],
  ] as const
) {
  const expr = parser.parse(esil);
  const actual = expr && foldIntegerExpression(expr, arch)?.constant.value;
  if (actual === undefined || BigInt(actual) !== BigInt(expected)) {
    throw Error(esil + " = " + actual);
  }
}
for (const count of [0n, 1n, 31n, 32n, 63n, 64n]) {
  const sign = 1n << 63n;
  for (
    const [op, value, expected] of [
      ["ASR", sign, -sign >> count],
      ["LSL", 1n, BigInt.asUintN(64, 1n << count)],
      ["LSR", sign, sign >> count],
    ] as const
  ) {
    const esil = [count, value, op].join(",");
    const result = foldIntegerExpression(parser.parse(esil)!, arch);
    if (!result || BigInt(result.constant.value) !== expected) {
      throw Error(esil);
    }
  }
}
for (const invalid of ["POPCNT", "1,CLZ", "3,a,=,POPCNT"]) {
  const lift = parser.liftAll(invalid);
  if (lift.complete || !(lift.effects[0] instanceof UnknownEffectExpression)) {
    throw Error(invalid);
  }
}
const high = parser.parse("a,b,L*,POP");
if (!(high instanceof BinaryOpExpression) || high.right.toString() !== "64") {
  throw Error("narrow L*");
}
for (
  const esil of [
    "3,1,b,=,a,&=",
    "3,1,b,=,a,~=",
    "3,1,b,=,a,+=[4]",
    "3,1,b,=,a,~,c,=",
  ]
) {
  const lift = parser.liftAll(esil);
  if (
    !lift.complete || lift.effects.length !== 2 || !lift.effects.every((x) =>
      x instanceof AssignExpression
    ) ||
    lift.effects[0].toString() !== "b = 1" ||
    !lift.effects[1].toString().includes("3")
  ) throw Error(esil + " " + lift.effects);
}
const parity = parser.liftAll(
  "0xcfc,t56d,-,DUP,!,zf,:=,DUP,63,SWAP,>>,sf,:=,DUP,255,&,POPCNT,1,&,!,pf,:=,t10d,=",
);
if (
  !parity.complete ||
  parity.effects.at(-1)?.toString() !== "t10d = esil_value_0_0"
) throw Error("lost full result " + parity.effects);
const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
for (
  const [esil, expected] of [["a,POPCNT", "__builtin_popcountll("], [
    "b,a,CLZ",
    "reflow_clz64(",
  ]]
) {
  const code = new CCodeGenerator().generateExpression(
    mapper.mapExpr(parser.parse(esil)!),
    0,
  );
  if (!code.startsWith(expected)) throw Error(code);
}
console.log("PASS bit counts, multiply halves and pending operands");

const swift = new SwiftCodeGenerator();
const wide = swift.generateExpression(mapper.mapExpr(high));
if (!wide.includes(".multipliedFullWidth(by:") || !wide.endsWith(".high")) {
  throw Error(wide);
}
const narrow = swift.generateExpression(
  mapper.mapExpr(parser.parse("64,a,b,*,>>")!),
);
if (narrow.includes("multipliedFullWidth")) throw Error(narrow);
