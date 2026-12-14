// test/swift-signature-test.ts
// Swift source signatures from demangled symbols: register lowering of the
// parameters and labeled, member-scoped rendering.

import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  BlockNode,
  ConstExpr,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import {
  swiftCallableSignature,
  swiftParameterParts,
  swiftScalarLowering,
} from "../src/semantics/SwiftABI.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";

function assertEq(name: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`FAIL ${name}\n  got:  ${g}\n  want: ${w}`);
  console.log(`PASS ${name}`);
}

assertEq("Int is one GPR", swiftScalarLowering("Int"), ["gpr"]);
assertEq("Double is one FPR", swiftScalarLowering("Double"), ["fpr"]);
assertEq("String is two GPRs", swiftScalarLowering("String"), ["gpr", "gpr"]);
assertEq("Bool? keeps one byte", swiftScalarLowering("Bool?"), ["gpr"]);
assertEq("Double? is payload plus tag", swiftScalarLowering("Double?"), [
  "gpr",
  "gpr",
]);
assertEq("resilient Date is passed by address", swiftScalarLowering("Date"), [
  "gpr",
]);
assertEq("unknown nominal has no layout", swiftScalarLowering("PowerFeature"), undefined);

// isNight(minute:brightness:wasNight:): x0, x1+x2, x3.
{
  const info = swiftSymbolInfo(
    "$s6Digues9NightRuleV02isB06minute10brightness03wasB0SbSgSi_SdSgSbtF",
  )!;
  const parts = swiftParameterParts(info.params, info.abiParams);
  assertEq(
    "isNight GPR assignment",
    parts.gpr.map((p) => `${p.param}.${p.part}`),
    ["0.0", "1.0", "1.1", "2.0"],
  );
}
// Mixed banks: Int in x0, Float in s0; the dead metatype self is dropped.
{
  const info = swiftSymbolInfo(
    "_$s6Digues11PowerSavingC8isActive9threshold12batteryLevelSbSi_SftFZTf4nnd_n",
  )!;
  assertEq("specialization keeps both params", info.abiParams, [0, 1]);
  const parts = swiftParameterParts(info.params, info.abiParams);
  assertEq("isActive GPRs", parts.gpr.map((p) => p.param), [0]);
  assertEq("isActive FPRs", parts.fpr.map((p) => p.param), [1]);
}
// A rewritten (existential-specialized) argument hides what follows.
{
  const info = swiftSymbolInfo(
    "_$s6Digues11ChatPreloadO4load_9accountId04chatF09including7timeoutAA0B5StoreC8Chatmail10CoreClient_p_S3iSgs8DurationVtYaFZTf4ennnnn_nAK9RPCClientC_Tt4g5",
  )!;
  assertEq("unknown specialization keeps no params", info.abiParams, []);
}
// Assignment stops at the first type without a known layout.
assertEq(
  "unknown type stops the assignment",
  swiftParameterParts(["Int", "PowerFeature", "Int"], [0, 1, 2]).gpr.map((
    p,
  ) => p.param),
  [0],
);

// Rendering: labels, static members and the owning type.
{
  const r: [number, number] = [0, 0];
  const sig = {
    kind: 0,
    name: "Digues.PowerSaving.isActive",
    returnType: { name: "Bool", size: 8 },
    parameters: [
      { name: "threshold", label: "threshold", type: { name: "Int" }, storage: "x0" },
      { name: "arg2", label: "for", type: { name: "Int" }, storage: "x1" },
      { name: "arg3", type: { name: "Int" }, storage: "x2" },
    ],
    isStaticMember: true,
    memberOf: "Digues.PowerSaving",
  } as any;
  const fn = new FunctionNode(
    r,
    "Digues.PowerSaving.isActive",
    sig,
    new BlockNode(r, []),
  );
  const text = new SwiftCodeGenerator().generateFunction(fn);
  assertEq(
    "static member renders in an extension with labels",
    text.split("\n").slice(0, 2),
    [
      "extension Digues.PowerSaving {",
      "    static func isActive(threshold: Int, for arg2: Int, _ arg3: Int) -> Bool {",
    ],
  );
}

// Optional<Bool> results: the byte's spare value 2 is nil.
{
  const r: [number, number] = [0, 0];
  const sig = {
    kind: 0,
    name: "isNight",
    returnType: { name: "Bool?", size: 8 },
    parameters: [],
  } as any;
  const body = new BlockNode(r, [
    new ReturnNode(r, new ConstExpr(r, 2 as any)),
    new ReturnNode(r, new ConstExpr(r, 1 as any)),
  ]);
  const text = new SwiftCodeGenerator().generateFunction(
    new FunctionNode(r, "isNight", sig, body),
  );
  assertEq("Bool? 2 is nil", text.includes("return nil"), true);
  assertEq("Bool? 1 is true", text.includes("return true"), true);
}

// Callee signatures let call sites recover forwarded register arguments.
assertEq(
  "static String parser takes two words",
  swiftCallableSignature(
    "parse",
    "_$s6Digues11RecoveryKeyO5parseySSSgSSFZTf4nd_n",
  ),
  {
    name: "parse",
    args: [{ name: "arg1", type: "int64_t" }, {
      name: "arg1_1",
      type: "int64_t",
    }],
    return: "int64_t",
  },
);
assertEq(
  "labeled Int parameters keep their labels",
  swiftCallableSignature(
    "date",
    "_$s6Digues9NightRuleV4date6minute10Foundation4DateVSi_tFZ",
  )?.args,
  [{ name: "minute", type: "int64_t" }],
);
assertEq(
  "floating-point parameters are left to r2",
  swiftCallableSignature(
    "isActive",
    "_$s6Digues11PowerSavingC8isActive9threshold12batteryLevelSbSi_SftFZTf4nnd_n",
  ),
  undefined,
);
assertEq(
  "value-type instance methods pass self after the parameters",
  swiftCallableSignature(
    "isNight",
    "$s6Digues9NightRuleV02isB06minute10brightness03wasB0SbSgSi_SdSgSbtF",
  ),
  undefined,
);

console.log("swift-signature: all assertions passed");
