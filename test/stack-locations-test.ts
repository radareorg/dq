import {
  BlockNode,
  FunctionNode,
  VariableDeclNode,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { stackLocations } from "../src/export/StackLocations.ts";
const ir = new IRFunction("example", 16);
const type = TypeInfo.integer(32);
const range: [number, number] = [16, 24];
const decl = (key: string) => new VariableDeclNode(range, key, type);
const fn = new FunctionNode(
  range,
  "example",
  { name: "example", parameters: [], returnType: type },
  new BlockNode(
    range,
    ["first", "second", "other", "hidden", "hidden", "unknown", "temp"].map(
      decl,
    ),
  ),
);
for (
  const [i, name] of [
    "first",
    "second",
    "other",
    "gone",
    "hidden",
    "other",
    "unknown",
  ].entries()
) {
  ir.localVarFacts.push({
    name,
    kind: "local",
    type,
    source: "afvj",
    storage: {
      kind: "stack",
      base: i ? "rbp" : "rsp",
      baseRole: i ? "frame" : "stack",
      offset: -4 * i,
      width: 32,
    },
    confidence: name === "unknown" ? "low" : "high",
  });
}
const slots = stackLocations(ir, fn);
if (
  slots.length !== 2 || slots[0].name !== "first" || slots[0].base !== "rsp" ||
  slots[0].offset !== 0 ||
  slots[1].base !== "rbp" || slots[1].offset !== -4 || slots[1].width !== 32
) throw Error(JSON.stringify(slots));
fn.hasCustomFrame = true;
if (stackLocations(ir, fn).length) throw Error("custom frame");
console.log("PASS exported native stack locations");
