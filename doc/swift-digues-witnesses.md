# Digues Swift comparison 7 – protocol witnesses

The [sixth comparison](swift-digues-equality.md) suggested forwarding
equality operands through transparent wrappers. I checked every such
Digues entry found by the stripped metadata reader and 26 controls in
both builds. The 19 wrappers represent 112 Digues conformances.

| Measure per build, 45 addresses | Before | After |
| --- | ---: | ---: |
| Bodies containing `reflow_control_indirect_jump` | 28 | 9 |
| Equality wrappers forwarding both operands | 0 | 19 |

The baseline was r2dq `875d0cb` and radare2 `2ed4915ab6`. The retest
used `8d29498` and `bc2e69696d`. The stripped output identifies 36
individual witnesses and lists aliases at seven shared entry points.
Of the other two, `0x100071e90` keeps a surviving gesture recognizer
symbol even though 21 conformances share the constant-true body.
The derived `StorageUsage` comparison at `0x1009e0eb8` has no witness
record.

## Check the metadata without using the answer as input

The [reader](../src/r2/SwiftWitnesses.ts) starts from the stripped
`__TEXT.__swift5_proto` section. This image has 1,842 signed relative
pointers to conformance descriptors. Resolve each displacement from its
own field. Check the type descriptor against `icj`, both imported
descriptors against relocations and the implementation against `__text`.
The reader accepts only the two verified layouts with flags `0x10000`
and `0x30000`. It discards addresses with partially decoded alias sets.

For example, the `BubbleCornerRadii` descriptor at `0x10159d100` points
to type `0x1018bffe4`. Fields +0 and +20 reference import slots
`0x101ba66d0` and `0x101ba66d8` for `$sSQMp` and `$sSQ2eeoiySbx_xtFZTq`.
The direct displacement at +24 gives `0x1008bb098`. This identifies
`Equatable.==` and its Boolean result even without the function name.
The executable comparison caught an integer ternary left in the stripped
`Bool` body. Both builds now return the floating comparison directly.

Only after building this index does the checker consult `nm` and Swift's
demangler on the symbolized twin. All 1,768 addresses have a `TW` text
symbol. Of these addresses, 182 have multiple records. Both the demangled
path check and the r2dq name and label check agree on 4,000 of 4,055
records including libraries. The 55 differences involve 35 local types
or their nested coding keys and 20 generated `__Key_` types in extensions.
For example, `Digues/Chat/Attachments/AppCatalogue.swift` declares
`Entry` inside `decode`. The shorter `icj` name loses that local scope.
Address agreement alone cannot establish the full Swift name.

Digues accounts for 3,708 records at 1,593 addresses. Selected requirements
are shown below. The last column counts distinct addresses starting with
an unconditional ARM64 branch. A branch alone does not establish a calling
convention.

| Requirement | Records | Addresses | Begin with `b` |
| --- | ---: | ---: | ---: |
| `Equatable.==` | 291 | 124 | 19 |
| `Hashable.hash(into:)` | 201 | 74 | 16 |
| `Hashable.hashValue` | 201 | 75 | 7 |
| `Identifiable.id` | 71 | 24 | 8 |
| `RawRepresentable.rawValue` | 29 | 28 | 6 |
| `View.body` | 314 | 314 | 152 |
| `Encodable.encode` | 34 | 34 | 0 |
| `Decodable.init` | 76 | 76 | 0 |

## Preserve both operands through the branch

At `0x100054768`, 110 aliases across all modules use one wrapper.
The stripped listing previously showed a parameterless `Int32` function
with an indirect jump. It now uses a neutral name and calls the shared
byte comparison.

```swift
func func_100054768(_ lhs: UnsafeRawPointer, _ rhs: UnsafeRawPointer) -> Bool {
    return func_10004cec8(lhs, rhs)
}
```

The rule requires a verified single-branch thunk and compatible equality
witnesses. It preserves explicit signatures. `HistoryItem` at
`0x1007f124c` has one owner and calls `0x1007f1250`. By contrast,
`PollOption` and `PollVoter` in `Shared/Webxdc/PollModel.swift` share
`0x100925c08` with two relay types. Analyzing the intermediate target
first can resolve `0x10091cb20` through to `0x1008597a8`. Both paths
must pass the same two pointers in order.

At `0x1008597cc`, `ldp x2, x3, [x8]` defines both inputs to later
comparisons. radare2 used to count `x3` as another argument even though
`aeafj` showed only `x0` and `x1` as argument inputs. The paired-load
fix in `658045d7e0` restores the two-argument `afsj` signature. The
additional radare2 regressions cover forwarded argument names and analysis
order in `aa`.

## Next step – recover associated result types

Three of the nine remaining jumps are `id` or `rawValue` getters. A
diagnostic on these pinned builds read 623 `__swift5_assocty` descriptors
and 658 substitutions. Joining by owner and protocol gave 100 matching
Digues getter records at 45 addresses. At 44 addresses all aliases agree
on one concrete result type. The exception points to a useful rule.

* At `0x10032a0e4` the body copies one byte from `[x20]` to `[x8]`.
  `ComposerPanelTab`, `PeerInfoPane`, `AppIconChoice` and `AutoNightMode`
  each declare `var id: Self { self }`. Use `Self` only when each
  substitution resolves to its own owner and the copy matches the layout.
* `DiguesFontScale` in `Digues/Design/Typography.swift` shares `id` and
  `rawValue` at `0x10059fbc8`. Its target indexes the seven values
  14, 15, 16, 17, 19, 23 and 26 at `0x101589138` and stores `d0` through
  `x8`. The associated type identifies `CGFloat`.
* In `Shared/ChatList/ChatFolder.swift`, `ChatFolderColor` shares its
  two String getters at `0x1008844e0`. In the same file `ChatFolderTabId`
  at `0x100881848` returns `"all"` or `uuid.uuidString`. Require evidence
  for the shared implementation before replacing `id` with `rawValue`.
* `PollOption`, `PollVoter` and two emoji types share `0x1007eff04`.
  Its target copies both words from `[x20]` to `[x8]` before a bridge
  retain. Preserve the stored String as the result across that call.

The diagnostic assumes this image's chained pointers. A general reader
needs to resolve symbolic references and validate receiver and result
storage before assigning types. The other six jumps require separate
handling. `NightRule`, `BotCommand` and `ChatFolder` hash into a mutable
hasher. `AppPickerTab`, `MediaPickerGallery` and `PollFormContent` return
an opaque view. Neither group supports the two-pointer equality rule.

## Repeat the comparison

```sh
make
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/compare-swift-digues.ts --witnesses "$symbolized" "$stripped"
```

The [driver](../test/scripts/compare-swift-digues.ts) checks both hashes.
The [witness check](../test/scripts/digues-swift-witnesses.ts) saves
`witnesses.tsv`, both listings and `forwarding.swift`. It checks each
target against the encoded branch and runs the stripped bodies as free
functions with the emitted parameters. A less-than probe distinguishes
argument order. All 38 probes passed. These probes test forwarding only.
The separate `--equality` mode passed 228 behavioral checks across both
builds.
