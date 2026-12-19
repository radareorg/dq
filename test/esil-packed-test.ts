import { EsilParser } from "../src/r2/esil.ts";
import {
  AssignExpression,
  MemoryExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";

const sizes = new Map([
  ["pc", 32],
  ["a", 8],
  ["b", 16],
  ["x0", 64],
  ["v1", 128],
  ["v1l", 64],
  ["v1h", 64],
  ["w2", 32],
]);
for (const order of ["little", "big"] as const) {
  const p = new EsilParser(sizes, "pc", false, undefined, () => order);
  const low = order === "little" ? "*(x0)" : "*(x0 + 0x8)";
  const high = order === "little" ? "*(x0 + 0x8)" : "*(x0)";
  for (
    const [esil, expected] of [
      ["x0,[16],v1,=", "v1 = *(x0)"],
      ["x0,[16],SWAP,v1,=", "v1l = " + high + "; v1h = " + low],
      ["x0,[16],w2,=,w3,=", "w2 = " + high + "; w3 = " + low],
      ["x0,[16],POP,w2,=", "w2 = " + low],
      ["v1,x0,=[16]", "*(x0) = v1"],
      [
        "x0,[16],x0,=,w2,=",
        "esil_value_0_0 = " + low + "; x0 = " + high + "; w2 = esil_value_0_0",
      ],
      [
        "x0,[4],b,2,x0,=[*]",
        "esil_value_0_0 = *(x0); *(x0) = b; *(x0 + 0x2) = esil_value_0_0",
      ],
      [
        "b,a,2,4,x0,+,=[*]",
        "esil_value_0_0 = (x0 + 4); *(esil_value_0_0) = a; *(esil_value_0_0 + 0x1) = b",
      ],
      ["7,a,=,0,x0,=[*]", "a = 7"],
    ]
  ) {
    const result = p.liftAll(esil);
    if (!result.complete || result.effects.join("; ") !== expected) {
      throw Error(esil + " " + result.effects);
    }
  }
  const list = p.liftAll("x0,7,b,a,4,x0,=[*]");
  if (!list.complete || list.effects.length !== 4) {
    throw Error(String(list.effects));
  }
  for (const [index, entry] of list.effects.entries()) {
    if (
      !(entry instanceof AssignExpression &&
        entry.dst instanceof MemoryExpression)
    ) throw Error(String(entry));
    const ref = entry.dst.memref;
    if (
      ref.sizeUnit !== "bytes" || ref.size !== [1, 2, 4, 8][index] ||
      ref.offset !== [0, 1, 3, 7][index]
    ) throw Error(String(entry));
  }
  for (
    const esil of [
      "a,b,x0,=[*]",
      "a,2,x0,=[*]",
      "v1,1,x0,=[*]",
      "a,129,x0,=[*]",
      "a,x0,=[16]",
      "x0,=[16]",
    ]
  ) {
    const result = p.liftAll(esil);
    if (
      result.complete || !(result.effects[0] instanceof UnknownEffectExpression)
    ) throw Error(esil);
  }
}
const parser = new EsilParser(sizes);
for (
  const esil of ["0,x0,+,DUP,tmp,=,[16],v1,=", "v1,0,x0,+,DUP,tmp,=,=[16]"]
) {
  const { complete, effects } = parser.liftAll(esil);
  const assignment = effects[0];
  if (
    !complete || effects.length !== 1 ||
    !(assignment instanceof AssignExpression)
  ) throw Error(esil);
  const mem = assignment.src instanceof MemoryExpression
    ? assignment.src
    : assignment.dst;
  if (
    !(mem instanceof MemoryExpression) || mem.memref.size !== 16 ||
    mem.memref.sizeUnit !== "bytes"
  ) throw Error(esil);
}
if (parser.liftAll("x0,[16],POP,w2,=").complete) {
  throw Error("assumed byte order");
}
console.log("PASS mixed-width register lists and packed ESIL transfers");
