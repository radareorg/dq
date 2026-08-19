// test/swift-mangling-test.ts
// Verify the minimal Swift mangled-signature type decoder against real
// symbols produced by swiftc (validated with `xcrun swift-demangle`).

import { decodeFunctionSignature } from "../src/types/SwiftMangling.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const names = (sig: any) => sig?.params.map((p: any) => p.name).join(",");

// a(String) -> Bool
{
  const sig = decodeFunctionSignature("_$s4main1aySbSSF");
  assert("String->Bool return is Bool", sig?.ret.name === "Bool");
  assert("String->Bool param is String", names(sig) === "String");
}
// b(Int) -> String
{
  const sig = decodeFunctionSignature("_$s4main1bySSSiF");
  assert("Int->String return is String", sig?.ret.name === "String");
  assert("Int->String param is Int", names(sig) === "Int");
}
// d(Double) -> Bool
{
  const sig = decodeFunctionSignature("_$s4main1dySbSdF");
  assert("Double->Bool return is Bool", sig?.ret.name === "Bool");
  assert("Double->Bool param is Double", names(sig) === "Double");
}
// e(String) -> ()
{
  const sig = decodeFunctionSignature("_$s4main1eyySSF");
  assert("String->Void return is Void", sig?.ret.name === "Void");
  assert("String->Void param is String", names(sig) === "String");
}
// g() -> Bool
{
  const sig = decodeFunctionSignature("_$s4main1gSbyF");
  assert("()->Bool return is Bool", sig?.ret.name === "Bool");
  assert("()->Bool has no params", names(sig) === "");
}
// isPassword(String) -> Bool (the real sample)
{
  const sig = decodeFunctionSignature("_$s4main10isPasswordySbSSF");
  assert("isPassword returns Bool", sig?.ret.name === "Bool");
  assert("isPassword takes String", names(sig) === "String");
}

// Bail-out cases: multi-param shorthand, tuples, non-Swift, methods.
assert(
  "multi-param shorthand bails",
  decodeFunctionSignature("_$s4main1cS2i_SitF") === undefined,
);
assert(
  "non-Swift symbol bails",
  decodeFunctionSignature("sym.imp.strlen") === undefined,
);
assert(
  "empty input bails",
  decodeFunctionSignature(undefined) === undefined,
);

console.log("swift-mangling: all assertions passed");
