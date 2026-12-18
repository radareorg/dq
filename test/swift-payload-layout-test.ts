import { swiftPayloadLayout } from "../src/semantics/SwiftPayloadLayout.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";

function descriptor(types: (string | undefined)[], change = "") {
  const bytes = new Uint8Array(16 + 12 * types.length);
  const data = new DataView(bytes.buffer);
  data.setUint16(8, types.filter(Boolean).length === 1 ? 2 : 3, true);
  data.setUint16(10, 12, true);
  data.setUint32(12, types.length, true);
  const fact: CPlusPlusClassFact = {
    name: "App.Event",
    swiftKind: "enum",
    methods: [],
    vtables: [],
    bases: [],
    fields: types.map((type, i) => {
      const start = 16 + 12 * i;
      data.setInt32(start + 4, type ? -100 : 0, true);
      data.setInt32(start + 8, -80, true);
      return { name: "item" + i, type, swiftRecord: 0x1000 + start };
    }),
  };
  switch (change) {
    case "indirect":
      bytes[16] = 1;
      break;
    case "wrong kind":
      bytes[8] = 2;
      break;
    case "no name":
      data.setUint32(24, 0, true);
      break;
    case "missing type":
      data.setUint32(20, 0, true);
      break;
    case "stride":
      bytes[10] = 8;
      break;
    case "count":
      bytes[12]++;
      break;
    case "moved":
      fact.fields[1].swiftRecord! += 4;
      break;
    case "unknown":
      fact.fields[0].swiftRecord = undefined;
      break;
  }
  const read = (addr: number, size: number) =>
    addr === 0x1000 && size === bytes.length
      ? Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
        .slice(change === "short" ? 2 : 0)
      : "";
  return swiftPayloadLayout(
    fact.name,
    change === "duplicate" ? [fact, fact] : [fact],
    read,
  );
}
const int = "Swift.Int", pair = "(x: Swift.Int, y: Swift.Int)";
const full = descriptor([int, pair, "(code: Swift.Int)"]);
if (
  full?.words !== 2 ||
  full.arms.map((a) => a.bindings.length).join() !== "1,2,1" ||
  full.arms[1].pattern.fields[1].label !== "y" ||
  full.arms[2].pattern.fields[0].label !== "code"
) {
  throw Error("wrong payload layout");
}
const optional = descriptor([int, undefined]);
for (const types of [[int], [int, pair]]) {
  const mixed = descriptor([...types, undefined, undefined, undefined]);
  const empty = mixed?.arms.slice(types.length);
  if (
    !empty || empty.map((a) => a.empty?.index).join() !== "0,1,2" ||
    !empty.every((a) =>
      a.tag === types.length && a.empty?.count === 3 && !a.bindings.length
    )
  ) {
    throw Error("empty tags must be distinguished by the payload");
  }
}
const labeled = descriptor(["(values: (Swift.Int, Swift.Int))", int]);
const field = labeled?.arms[0].pattern.fields[0];
if (
  field?.label !== "values" || typeof field.value === "string" ||
  !("tuple" in field.value) ||
  field.value.tuple.length !== 2
) throw Error("tuple field split into two arguments");
if (optional?.words !== 1 || optional.arms[1].bindings.length !== 0) {
  throw Error("missing empty case");
}
const nested = descriptor(["Swift.Int?", int]);
if (
  nested?.arms.map((a) => a.tag).join() !== "0,1,128" ||
  nested.arms[2].mask !== 128
) throw Error("nested discriminator");
for (
  const change of [
    "short",
    "indirect",
    "wrong kind",
    "stride",
    "count",
    "moved",
    "unknown",
    "duplicate",
    "no name",
    "missing type",
  ]
) {
  if (descriptor([int, pair], change)) throw Error(change);
}
for (
  const types of [
    [int, "Swift.Double"],
    [undefined, int],
    ["App.Event", int],
    ["(Swift.Int, Swift.UInt8)", int],
    [int, "(x: Swift.Int, x: Swift.Int)"],
  ]
) {
  if (descriptor(types)) throw Error("unsupported layout " + types);
}
