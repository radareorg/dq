// test/swift-demangler-test.ts
// Swift 5 symbol demangling against real swiftc output from an iOS app,
// with expectations taken from `swift demangle --simplified`.

import {
  demangleSwiftSymbol,
  swiftDisplayName,
  swiftSymbolInfo,
} from "../src/semantics/SwiftDemangler.ts";
import { swiftNameFromMangled } from "../src/semantics/SwiftMangling.ts";

function assertEq(name: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`FAIL ${name}\n  got:  ${g}\n  want: ${w}`);
  console.log(`PASS ${name}`);
}

const texts: Array<[string, string]> = [
  // Word substitutions: `02isB0` is "is" + word 1 ("Night").
  [
    "$s6Digues9NightRuleV02isB06minute10brightness03wasB0SbSgSi_SdSgSbtF",
    "NightRule.isNight(minute:brightness:wasNight:)",
  ],
  [
    "_$s6Digues11PowerSavingC8isActive9threshold12batteryLevelSbSi_SftFZTf4nnd_n",
    "specialized static PowerSaving.isActive(threshold:batteryLevel:)",
  ],
  [
    "_$s6Digues9NightRuleV6minute2ofSi10Foundation4DateV_tFZTf4nd_n",
    "specialized static NightRule.minute(of:)",
  ],
  [
    "_$s6Digues11RecoveryKeyO4save_3for7serviceSbSS_S2StFZTf4nnnd_n",
    "specialized static RecoveryKey.save(_:for:service:)",
  ],
  [
    "_$s6Digues11PowerSavingC6updateyyFy10Foundation12NotificationVYbcfU_TA",
    "partial apply for closure #1 in PowerSaving.update()",
  ],
  [
    "_$s6Digues9NightRuleVSHAASH9hashValueSivgTW",
    "protocol witness for Hashable.hashValue.getter in conformance NightRule",
  ],
  // Private declaration names, substitutions and protocol existentials.
  [
    "_$s6Digues11RecoveryKeyO7grouped33_B95945C8128DE64376B4A9D064F59089LLyS2SFZTf4nd_n",
    "specialized static RecoveryKey.grouped(_:)",
  ],
  [
    "_$s6Digues11RecoveryKeyO5inUse_6clientSbSS_8Chatmail10CoreClient_ptYaFZTf4nnnd_nTY3_",
    "specialized static RecoveryKey.inUse(_:client:)",
  ],
  // Generic specialization with its substitution list, then subscripts.
  [
    "_$sSh8containsySbxF6Digues12PowerFeatureO_Tg5",
    "specialized Set.contains(_:)",
  ],
  [
    "_$s6Digues11PowerSavingC4isOnSbAA0B7FeatureO_tcig",
    "PowerSaving.subscript.getter",
  ],
  // Metadata and value witnesses.
  ["_$s10Foundation8CalendarVMa", "type metadata accessor for Calendar"],
  [
    "_$s6Digues9NightRuleVwet",
    "getEnumTagSinglePayload for NightRule",
  ],
  // Generic requirements and dependent member types.
  [
    "_$s10Foundation4DataV6append10contentsOfyx_tSTRzs5UInt8V7ElementRtzlFySRyAGGXEfU_TA",
    "partial apply for closure #1 in Data.append(contentsOf:)",
  ],
  // Function-typed variables carry a label list.
  [
    "_$s6Digues20AttachmentBarAddView33_BC051B256958FD607B364077B6A63BC3LLV5fetchy10Foundation4DataVAF3URLV_SitYaKcvg",
    "AttachmentBarAddView.fetch.getter",
  ],
  // Struct `fC` is a plain init; class `fC` allocates.
  [
    "_$s6Digues11PreviewBody33_BE46DA26D01F1B0CE83312033238E79BLLC5limitADSi_tcfCTf4nd_n",
    "specialized PreviewBody.__allocating_init(limit:)",
  ],
  [
    "_$s6Digues0A5ThemeV10ListColorsV17disclosureChevron7SwiftUI5ColorVvM",
    "DiguesTheme.ListColors.disclosureChevron.modify",
  ],
];
for (const [symbol, want] of texts) {
  assertEq(`demangle ${want}`, demangleSwiftSymbol(symbol), want);
}

// Source signature facts: labels become parameter names, types map 1:1.
{
  const info = swiftSymbolInfo("$s5Cases3optyS2iSgF")!;
  assertEq("qualified optional", info.paramNominals?.[0]?.name, "Swift.Int?");
  assertEq("qualified result", info.resultNominal?.name, "Swift.Int");
}
for (const [prefix, module] of [["AA", "Cases"], ["5Other", "Other"]]) {
  const info = swiftSymbolInfo(`$s5Cases6decideySi${prefix}4ModeO_SitF`)!;
  assertEq("simplified type names", info.params, ["Mode", "Int"]);
  assertEq("qualified parameter from " + module, info.paramNominals, [
    { kind: "Enum", name: module + ".Mode" },
    { kind: "Structure", name: "Swift.Int" },
  ]);
}
{
  const info = swiftSymbolInfo(
    "$s6Digues9NightRuleV02isB06minute10brightness03wasB0SbSgSi_SdSgSbtF",
  )!;
  assertEq("isNight path", info.path, ["Digues", "NightRule", "isNight"]);
  assertEq("isNight owner", info.owner, "Digues.NightRule");
  assertEq("isNight labels", info.labels, ["minute", "brightness", "wasNight"]);
  assertEq("isNight params", info.params, ["Int", "Double?", "Bool"]);
  assertEq("isNight result", info.result, "Bool?");
  assertEq("isNight is an instance method", info.isStatic, false);
}
{
  const info = swiftSymbolInfo(
    "_$s6Digues11RecoveryKeyO4save_3for7serviceSbSS_S2StFZTf4nnnd_n",
  )!;
  assertEq("unlabeled first argument", info.labels, [undefined, "for", "service"]);
  assertEq("S2S repeats String", info.params, ["String", "String", "String"]);
  assertEq("static method", info.isStatic, true);
}

// Display names: dotted entity paths without mangling or specialization
// suffixes; thunks and async parts stay distinguishable.
const names: Array<[string, string]> = [
  [
    "_$s6Digues9NightRuleV6minute2ofSi10Foundation4DateV_tFZTf4nd_n",
    "Digues.NightRule.minute",
  ],
  [
    "_$s6Digues11PowerSavingC6updateyyFy10Foundation12NotificationVYbcfU_TA",
    "Digues.PowerSaving.update.closure1.partialApply",
  ],
  [
    "_$s6Digues11RecoveryKeyO5inUse_6clientSbSS_8Chatmail10CoreClient_ptYaFZTf4nnnd_nTQ0_",
    "Digues.RecoveryKey.inUse.resume1",
  ],
  ["_$s6Digues9NightRuleVSHAASH9hashValueSivgTW", "Digues.NightRule.hashValue.getter"],
  ["imp.$s10Foundation8CalendarVMa".slice(4), "Foundation.Calendar.metadataAccessor"],
  ["_$sSS10uppercasedSSyF", "Swift.String.uppercased"],
];
for (const [symbol, want] of names) {
  assertEq(`display ${want}`, swiftDisplayName(symbol), want);
}

// The shared name helper prefers the demangler and keeps its fallback for
// truncated r2 names it cannot parse.
assertEq(
  "swiftNameFromMangled uses the demangler",
  swiftNameFromMangled(
    "$s6Digues9NightRuleV02isB06minute10brightness03wasB0SbSgSi_SdSgSbtF",
  ),
  "Digues.NightRule.isNight",
);
assertEq("non-Swift input", swiftDisplayName("sym.imp.strlen"), undefined);
assertEq("truncated input", swiftDisplayName("$s6Digues9NightRu"), undefined);

console.log("swift-demangler: all assertions passed");
