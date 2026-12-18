import { swiftDirectValue } from "../src/semantics/SwiftDirect.ts";
import {
  swiftABIReturnWordCount,
  swiftParameterParts,
} from "../src/semantics/SwiftABI.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";

const pair: CPlusPlusClassFact = {
  name: "Shapes.Pair",
  swiftKind: "struct",
  methods: [],
  bases: [],
  vtables: [],
  fields: [{ name: "first", type: "Swift.Double", offset: 0 }, {
    name: "second",
    type: "Swift.Double",
    offset: 8,
  }],
};
const cc = {
  args: [],
  ret: "x0",
  rets: ["x0", "x1", "x2", "x3"],
  fprets: ["{d0,s0,v0,q0}", "{d1,s1,v1,q1}", "d2", "d3"],
};
for (
  const [type, slots] of [
    ["Pair", "d0,d1"],
    ["Pair?", "x0,x1,x2"],
    ["Double?", "x0,x1"],
    ["(Double, Int, Double, Int)", "d0,x0,d1,x1"],
    ["(x: Double, y: Double)?", "x0,x1,x2"],
    ["(Int, Int, Int)?", "x0,x1,x2,x3"],
  ]
) {
  const value = swiftDirectValue(type, "Shapes", [pair], cc);
  if (
    !value ||
    [...value.fields.map((f) => f.register), ...value.tag ? [value.tag] : []]
        .join() !== slots
  ) throw Error(type);
}
if (
  swiftABIReturnWordCount({ name: "(Double, Double)?", size: 136 }) !== 3 ||
  swiftParameterParts(["(Double, Double)?", "Double", "Int"], [0, 1, 2]).gpr
      .map((p) => p.param).join() !== "0,0,0,2"
) throw Error("wrong bank");
if (
  swiftDirectValue("Pair?", "Other", [pair]) ||
  swiftDirectValue("Pair?", "Shapes", [pair, pair]) ||
  swiftDirectValue("Pair?", "Shapes", [pair], { ...cc, rets: ["x0", "x1"] }) ||
  swiftDirectValue("Pair", "Shapes", [pair], { ...cc, fprets: ["d0", "s0"] }) ||
  swiftDirectValue("(Int, Int, Int, Int)?") ||
  swiftDirectValue("(Double, Bool)?")
) throw Error("ambiguous layout");
pair.fields[1].offset = 4;
if (swiftDirectValue("Pair?", "Shapes", [pair])) throw Error("packed layout");
