import { swiftCallableType } from "../src/semantics/SwiftFunctionTypes.ts";
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
// These exact DWARF types were produced by swiftc 6.4 (-g -emit-ir), then
// independently checked with swift-demangle. The y/d suffix records arguments
// and results; repeated standard-library tokens precede it in source order.
for (
  const [mangled, expected] of [
    ["$sS2iIgyd_D", "(Int) -> Int"],
    ["$sS3iIgyyd_D", "(Int, Int) -> Int"],
    ["$sS2bIgyd_D", "(Bool) -> Bool"],
    ["$sSiIgd_D", "() -> Int"],
    ["$sSdSiIgyd_D", "(Double) -> Int"],
    ["$sSiIgy_D", "(Int) -> Void"],
    ["$sIg_D", "() -> Void"],
  ] as const
) {
  assert(
    `decodes verified Swift callable ${mangled}`,
    swiftCallableType(mangled)?.name === expected,
  );
}
const narrow = swiftCallableType("$sS2iIgyd_D const", 32);
assert(
  "native Int and thick function size follow the target pointer width",
  narrow?.size === 64 && narrow.callable.resultType.size === 32 &&
    narrow.callable.parameterTypes[0].size === 32,
);
assert(
  "DWARF const qualification preserves callable type evidence",
  swiftCallableType("const $sS2iIgyd_D")?.callable.resultType.name === "Int",
);
for (
  const name of [
    "$sS2is5Error_pIgydzo_D",
    "$sS2iIgyad_D",
    "$sS2iIgyd_D *",
    "$sS2iIgyd_D unknown",
    "$sS2iIgyyd_D",
    "$sS99iIgyd_D",
    "$sxIxyd_D",
    "callback",
    "(Int) -> Int",
  ]
) {
  assert(
    `unsupported or incomplete type stays opaque: ${name}`,
    swiftCallableType(name) === undefined,
  );
}
