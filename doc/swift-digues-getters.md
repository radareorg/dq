# Digues Swift comparison 8 – results of protocol getters

The [witness comparison](swift-digues-witnesses.md) identified 71
`Identifiable.id` records and 29 `RawRepresentable.rawValue` records
at 45 addresses. I compared those addresses on both original ARM64
binaries. The baseline was r2dq `4fefe9d` with radare2 `bc2e69696d`.
The retest includes the getter changes through `311d7ab`, the indirect
result export fix and radare2 `a56372f221`. The same 33 bodies changed
in each build. The other 12 listings were byte-for-byte unchanged.

| Bodies per build | Before | After |
| --- | ---: | ---: |
| Indirect jump placeholder | 7 | 0 |
| `return 0` | 23 | 0 |
| `-> Int32` | 42 | 10 |
| Raw store to `(x8).pointee` | 30 | 6 |
| Named enum switch cases | 0 | 23 |

These counts use the same analysis order and `bin.relocs.apply=true`.
The optional checker below runs with the default relocation setting.
Its independent descriptor scan matched all 100 associated results.
In a separate run that also listed the intermediate branch targets,
radare2 warned about a missing function at `0x10087e99c` in both
revisions. Running `af` there before listing the wrappers cleared the
warning. The getter checks passed in both analysis orders.

## What established the result

* The [metadata reader](../src/r2/SwiftAssociatedTypes.ts) joins the
  type descriptor address and the protocol's associated type. For example,
  `ComposerPanelTab.id` returns `Self` and `rawValue` returns a String.
  For an unpatched indirect reference, the rebase addend from `irj`
  must agree with the slot's current image offset and a known descriptor.
  Older radare2 versions can still resolve already patched slots.
* The [copy checks](../src/semantics/SwiftWitnessGetter.ts) require
  the correct loads from `x20` and stores through `x8`. At `0x1007eff04`
  the shared String getter branches to `0x10004dbdc`. Both words are
  stored before `swift_bridgeObjectRetain`. The recovered function
  returns the String. For shared code it describes the value being
  copied without choosing a field name from one of several owners.
* At `0x100072c94`, `x19` saves the result pointer. The metadata
  accessor resolves to Foundation's UUID. The tail call uses
  `initializeWithCopy`, with `x19` as destination and `x20` as source.
  This agrees with `AttachmentBar.Entry` and `PollFormContent.OptionItem`.
  The forwarding entry at `0x10043f3d4` reaches the same operation.
  Analyzing its intermediate branch at `0x1004091fc` exposed a second
  problem. After visiting the target, `pdq` exported a C prototype
  that lost the indirect result and changed the wrapper input to `void *`.
  The exporter now preserves the machine signature when the source
  return was lifted from a caller-owned buffer. The checker analyzes
  that branch first to exercise this order.
* At `0x10077226c`, `Shared/App/ICloudProfile.swift` supplies an
  independent check. The first stored field is `address: String`.
  The getter now emits `return self.address.lowercased()`. Recovery
  verifies the imported method signature and both words of its result.
* The [enum evaluator](../src/semantics/SwiftEnumGetter.ts) follows
  each tag of a payload-free enum through one straight-line body. It
  decodes both selected words at the final store or reads a bounded
  immutable table. It rejects the property if any case is unknown.
  This recovers 24 properties, including one single-case constant.
  `PowerFeature.stickerAnimations` returns `"animateStickers"`,
  `responseFormat` returns `"response_format"` and `DiguesFontScale`
  returns all seven point sizes, including the jump from 19 to 23.

## Repeat the comparison

Use the [original binaries](swift-digues.md), `test-digues/source`,
Swift and a radare2 build with relocation addends in `irj`.

```sh
make
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/compare-swift-digues.ts --getters "$symbolized" "$stripped"
```

The [checker](../test/scripts/digues-swift-getters.ts) reads the original
case declarations. It supplies minimal enum and struct definitions for
the app types and runs the emitted properties and copy functions in Swift.
Each build passed 99 enum cases, 21 copies and three address conversions.
The checker writes the generated Swift, listings and witness table to a
temporary directory. It does not rebuild or run the iOS app.

## Remaining cases

The 12 unchanged bodies include payload enums and getters calling other
functions. Two useful next tests are `QRScan.CodingKeys` at `0x10076f5f4`
and `AppIconChoice` at `0x10090a588`. Both load the enum byte into `w0`,
call a helper and store `x0,x1` through saved `x19`. The helpers dispatch
through byte-offset jump tables. Check every target against the reflected
tag count before folding those paths. The original source includes
`contactId = "contact_id"` and `standard = "Default"`. A mapping derived
from case names alone would miss both. `ChatFolderTabId.id` is a useful
negative control because its folder case reads a UUID payload.
