import { EsilParser } from "../src/r2/esil.ts";
import {
  ConditionalEffectExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";

const p = new EsilParser(new Map([["cf", 1]]), "pc", true);
// x86 `bt`: the flag must keep its conditional half, with or without flags.
for (const keepFlags of [false, true]) {
  const lift = new EsilParser(new Map([["cf", 1]]), "pc", keepFlags)
    .liftAll("0,cf,:=,a,b,&,?{,1,cf,:=,}");
  if (!lift.complete || lift.effects.join("; ") !== "cf = ((b & a) != 0)") {
    throw Error("conditional flag: " + lift.effects);
  }
}
for (
  const [esil, expected] of [
    ["1,a,=,BREAK,2,b,=,0,1,TRAP", "a = 1"],
    ["guard,?{,1,a,=,BREAK,},2,b,=", "if (guard) { a = 1 } else { b = 2 }"],
    [
      "guard,?{,BREAK,}{,1,b,=,},2,c,=",
      "if (guard) {  } else { b = 1; c = 2 }",
    ],
    [
      "guard,?{,1,a,=,BREAK,}{,2,b,=,BREAK,},3,c,=",
      "if (guard) { a = 1 } else { b = 2 }",
    ],
    [
      "g,?{,h,?{,1,a,=,BREAK,},2,b,=,},3,c,=",
      "if (g) { if (h) { a = 1 } else { b = 2; c = 3 } } else { c = 3 }",
    ],
    ["5,GOTO,1,a,=,2,b,=", "b = 2"],
    ["6,GOTO,,1,a,=,2,b,=", "b = 2"],
    ["1,a,=;2,b,=", "a = 1"],
    ["1,done,=,BREAK", "done = 1"],
    ["4,a,=", "a = 4"],
    ["0,?{,TRAP,}{,3,a,=,}", "a = 3"],
    ["1,?{,2,a,=,BREAK,}{,STACK,},TODO", "a = 2"],
  ]
) {
  const lift = p.liftAll(esil);
  if (!lift.complete || lift.effects.join("; ") !== expected) {
    throw Error(esil + " " + lift.effects);
  }
}
for (
  const esil of [
    "a,GOTO",
    "0,GOTO",
    "123,GOTO",
    "4,GOTO,g,?{,1,a,=,}",
    "x,?{,BREAK,},2,1,TRAP",
    "x,?{,1,a,=,2,}{,3,a,=,}",
  ]
) {
  const lift = p.liftAll(esil);
  if (lift.complete || !(lift.effects[0] instanceof UnknownEffectExpression)) {
    throw Error(esil);
  }
}
const mixed = p.liftAll("count,?{,1,cf,<<,0,cf,:=,}{,x,},dst,=", 0x10);
const branch = mixed.effects[0];
if (
  !mixed.complete || !(branch instanceof ConditionalEffectExpression) ||
  branch.whenTrue.map(String).join("; ") !==
    "esil_value_10_0 = (cf << 1); cf = 0; esil_value_10_1 = esil_value_10_0" ||
  branch.whenFalse.join("") !== "esil_value_10_1 = x" ||
  mixed.effects[1].toString() !== "dst = esil_value_10_1"
) throw Error("mixed " + mixed.effects);
console.log(
  "PASS conditional exits, forward jumps and mixed value/effect arms",
);
