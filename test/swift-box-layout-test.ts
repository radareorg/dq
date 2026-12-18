import { recursiveDescriptor } from "./fixtures/swift-recursive.ts";
import { swiftPayloadLayout } from "../src/semantics/SwiftPayloadLayout.ts";
for (const packed of [false, true]) {
  const triple = recursiveDescriptor(packed, "triple");
  const branch = swiftPayloadLayout(
    triple.fact.name,
    [triple.fact],
    triple.readHex,
  )?.arms[1];
  if (
    branch?.bindings.join() !== "child1,child2,child3" ||
    branch.box?.map((field) => field.offset).join() !==
      (packed ? "16,24,32" : "16,32,48")
  ) {
    throw Error("wrong triple child positions");
  }
  for (
    const change of [
      "",
      "owner",
      "child",
      "flag",
      "repeat",
      "ref",
      "scalar",
      "truncated",
      "triple-bad",
    ]
  ) {
    const { fact, readHex } = recursiveDescriptor(packed, change);
    const layout = swiftPayloadLayout(fact.name, [fact], readHex);
    if (change) {
      if (layout) throw Error("accepted bad recursive record: " + change);
      continue;
    }
    if (!layout || layout.boxMode !== (packed ? "packed" : "split")) {
      throw Error("missing recursive layout");
    }
    const [leaf, binary, scaled] = layout.arms;
    if (
      !!leaf.box !== packed || binary.box?.map((f) =>
          f.offset
        ).join() !== (packed ? "16,24" : "16,32") ||
      binary.box.some((f) => !f.child) || scaled.box?.[0].child ||
      scaled.box?.[1].offset !== 24 ||
      !scaled.box?.[1].child
    ) throw Error("incorrect recursive projections");
  }
}
