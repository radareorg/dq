// test/symbol-name-test.ts
// Readable rendering of demangled Swift/C++ symbol names.

import {
  humanizeSymbolName,
  isInstrumentationSymbol,
  symbolToCIdentifier,
} from "../src/utils/SymbolName.ts";

function assertEq(name: string, got: string, want: string): void {
  if (got !== want) throw new Error(`FAIL ${name}: got "${got}" want "${want}"`);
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

// Ordinary C names pass through unharmed.
assertEq("plain name", humanizeSymbolName("sym.imp.strcoll"), "strcoll");
assertEq("plain c ident", symbolToCIdentifier("sym.imp.printf"), "printf");
