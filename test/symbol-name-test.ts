// test/symbol-name-test.ts
// Readable rendering of demangled Swift/C++ symbol names.

import {
  humanizeSymbolName,
  isInstrumentationSymbol,
  isRegisterCallTarget,
  stripR2SymbolPrefix,
  symbolToCIdentifier,
} from "../src/utils/SymbolName.ts";
import {
  swiftNameFromMangled,
  swiftTypeNameFromMangled,
} from "../src/semantics/SwiftMangling.ts";

function assertEq(name: string, got: string, want: string): void {
  if (got !== want) {
    throw new Error(`FAIL ${name}: got "${got}" want "${want}"`);
  }
  console.log(`PASS ${name}`);
}
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// Real-demangler output: strip static/extension/args/return.
assertEq(
  "extension method",
  humanizeSymbolName("static (extension in SwiftUI):SwiftUI.App.main() -> ()"),
  "SwiftUI.App.main",
);

// r2 abbreviated form: doubled dots and mangling tail.
assertEq(
  "abbreviated main",
  humanizeSymbolName("sym.imp.SwiftUI.App..main_...FZ_"),
  "SwiftUI.App.main",
);

// Accessor tails map to .getter/.setter.
assertEq(
  "getter tail",
  humanizeSymbolName("sym.imp.SwiftUI.State.wrappedValue_...g_"),
  "SwiftUI.State.wrappedValue.getter",
);
assertEq(
  "setter tail",
  humanizeSymbolName("sym.imp.SwiftUI.State.wrappedValue_...s_"),
  "SwiftUI.State.wrappedValue.setter",
);

// A 400-char closure thunk collapses to a short handle.
const giant = "..VyAE0D0PAEE7paddingyQrAE4EdgeO3SetV_12CoreGraphics7CGFloat" +
  "VSgtFQOyAE4TextV_Qo__AiEEAJyQrAN_ARtFQOyAiEE14textFieldStyleyQrqd__" +
  "AE0oqR0Rd__lFQOyAE06SecureQ0VyATG_AE013RoundedBorderoqR0VQo__Qo_yXEfU_";
assert(
  "giant closure collapses",
  humanizeSymbolName(giant).length < 40,
);

// Instrumentation counters get a short synthetic name, not a wall of text.
assert(
  "profc detected",
  isInstrumentationSymbol(
    "sym.___profc__Users_x_ContentView.swift:_s13PasswordCheck11ContentViewV",
  ),
);
const profcName = humanizeSymbolName(
  "sym.___profc__Users_x_App.swift:_s13PasswordCheck05checkA0ySbSSF",
);
const objectCounter =
  "obj.___profc__Users_x_ContentView.swift:_s13PasswordCheck11ContentViewV" +
  "4bodyQrvg".repeat(30);
assert(
  "object counter names are bounded valid identifiers with distinct handles",
  /^profc_[A-Za-z0-9_]+$/.test(humanizeSymbolName(objectCounter)) &&
    humanizeSymbolName(objectCounter).length < 40 &&
    humanizeSymbolName(objectCounter) !==
      humanizeSymbolName(objectCounter + "yycfU_"),
);
assertEq(
  "object prefix preserves ABI name",
  stripR2SymbolPrefix("obj.___profc_main"),
  "___profc_main",
);
assert(
  "profc humanized short",
  profcName.startsWith("profc_") && profcName.length < 40 &&
    !profcName.includes("/") && !profcName.includes(":"),
);

// C identifier form: dots and punctuation fold to underscores.
assertEq(
  "c identifier",
  symbolToCIdentifier("static (extension in SwiftUI):SwiftUI.App.main() -> ()"),
  "SwiftUI_App_main",
);

// An r2 mid-symbol abbreviation keeps the readable head before the `...`.
assertEq(
  "mid-abbreviation keeps head",
  humanizeSymbolName(
    "sym.imp._stringCompareWithSmolCheck..._9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF",
  ),
  "stringCompareWithSmolCheck",
);

// Ordinary C names pass through unharmed.
assertEq("plain name", humanizeSymbolName("sym.imp.strcoll"), "strcoll");
assertEq("plain c ident", symbolToCIdentifier("sym.imp.printf"), "printf");
assertEq(
  "r2 prefix stripping preserves ABI underscores",
  stripR2SymbolPrefix("dbg.__cxa_throw"),
  "__cxa_throw",
);

// Swift entity path recovered from the raw mangled name (r2 front-truncates
// these long SwiftUI symbols, so they'd otherwise collapse to closure.thunk).
assertEq(
  "simple function",
  swiftNameFromMangled("_$s4main10isPasswordySbSSF")!,
  "main.isPassword",
);
assertEq(
  "property getter",
  swiftNameFromMangled("_$s13PasswordCheck11ContentViewV4bodyQrvg")!,
  "PasswordCheck.ContentView.body.getter",
);
// Sibling closures under one property get distinct names from the U-chain.
assertEq(
  "closure U_",
  swiftNameFromMangled("_$s13PasswordCheck11ContentViewV4bodyQrvg…GyXEfU_")!,
  "PasswordCheck.ContentView.body.closure0",
);
assertEq(
  "nested closure U_ U_",
  swiftNameFromMangled(
    "_$s13PasswordCheck11ContentViewV4bodyQrvg…yXEfU_yycfU_",
  )!,
  "PasswordCheck.ContentView.body.closure00",
);
assertEq(
  "closure U0_ is index 1",
  swiftNameFromMangled(
    "_$s13PasswordCheck11ContentViewV4bodyQrvg…yXEfU_A24_yXEfU0_",
  )!,
  "PasswordCheck.ContentView.body.closure01",
);
assert(
  "non-Swift symbol yields nothing",
  swiftNameFromMangled("sym.imp.strlen") === undefined,
);
assert(
  "single-component mangling yields nothing",
  swiftNameFromMangled("_$s4mainySbF") === undefined,
);

// Enclosing type name (for linking a method/closure to its class fields).
assertEq(
  "type of a member closure",
  swiftTypeNameFromMangled("_$s13PasswordCheck11ContentViewV4bodyQrvg…yycfU_")!,
  "PasswordCheck.ContentView",
);
assert(
  "free function has no enclosing type",
  swiftTypeNameFromMangled("_$s4main10isPasswordySbSSF") === undefined,
);

// Swift runtime metadata / witness-table globals collapse to a compact form.
assertEq(
  "type-metadata global keeps the type head and a .metadata marker",
  humanizeSymbolName(
    "sym.SwiftUI.ModifiedContent...VyAA4TextVAA14_PaddingLayoutVG_Qo_tMD",
  ),
  "SwiftUI.ModifiedContent.metadata",
);
assertEq(
  "metadata accessor is marked",
  humanizeSymbolName("sym.imp.SwiftUI.Alert.Button...VMa"),
  "SwiftUI.Alert.Button.metadata",
);
assertEq(
  "witness-table global is marked",
  humanizeSymbolName(
    "sym.SwiftUI.ModifiedContent...VyACyAA4TextVGAA4ViewA2aPRzlWL",
  ),
  "SwiftUI.ModifiedContent.witnessTable",
);

// Register call targets (indirect dispatch through a loaded pointer).
assert("x8 is a register call target", isRegisterCallTarget("x8"));
assert("w21 is a register call target", isRegisterCallTarget("w21"));
assert("rax is a register call target", isRegisterCallTarget("rax"));
assert("a named symbol is not", !isRegisterCallTarget("SwiftUI.Text.Storage"));
assert("strlen is not a register", !isRegisterCallTarget("strlen"));
