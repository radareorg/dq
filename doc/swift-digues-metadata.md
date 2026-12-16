# Digues Swift comparison 4 – reflection, getters and enum initializers

I compared **28 ARM64 entry points per build** with the corresponding
Swift in `test-digues/source`. This includes two compiler-generated shared
getter implementations. The decompiler sources match `fd3204f`.
The [previous comparison](swift-digues-calls.md) used a different sample.

**Start with result recovery.** In this sample all 56 listings had zero
unresolved jumps, raw flags or unknown ESIL effects. Four stripped getters
returned a literal zero, two returned the result of an observation call,
and one symbolized layout function returned a pointer as a floating-point
width. These mistakes need tests for what each function returns.

| Observation | With symbols | Stripped |
| --- | ---: | ---: |
| `VoicePlayback` wrappers that only return 0 | 0 | 4 |
| Getters returning `ObservationRegistrar.access`, including a shared helper | 0 | 3 |
| Enum initializers passing `"d", "d", "d"` | 8 | 8 |
| References rendered as `closure.thunk` | 8 | 1 |
| Generic parameter names `argN` | 18 | 35 |
| Decimal calls to import stubs | 0 | 14 |

I tested the r2dq changes below in temporary copies. They are independent
experiments, with no production changes to r2dq. Five fixes to radare2
are committed locally. They improve the metadata available to r2dq.
The final listings still need the recovery steps below.

## 1. Select the result register at the exit

In `Digues/App/SystemTabs.swift:497–502`, `SplitRoot.columnWidth` at
`0x10003ffb4` returns `CGFloat`. With symbols the signature is right but the
last line is `return x0`. The stripped listing returns `d0`. The known
Swift signature takes an early exit from
[recoverFloatReturn](../src/semantics/FloatReturn.ts) that handles only
`Float` and `Double`. Treating the demangler's `CGFloat` as a 64-bit
floating result on this ARM64 target changed exactly that last line.

* `d0,d1` hold the container size. `x0` points to the optional rectangle.
  At `0x10003ffcc` the code reads **one byte** at +32. `arg1[4]` on a
  pointer to Double incorrectly suggests a full floating load.
* With a vertical fold the result is its midpoint rounded down. Otherwise
  one block at `0x100040044` computes the bounded width. The listing copies
  this block four times. Recover the shared fallback after the guards.
* The five cases in `DiguesTests/SplitColumnTests.swift` give 320, 455, 475,
  320 and 300 in declaration order. Preserve the 300 cap for a 600-wide
  container even though the usual minimum is 320.

**Unknown signatures need a separate rule.** In
`Digues/Chat/MediaViewer/VideoPlayback.swift:8–10`, the stripped getters
for `time` and `duration` return the observation call as `Int32`.
At `0x1002646fc` and `0x1002648c0` the actual return is a load into `d0`
from offsets 32 and 40. Earlier writes to `x0` set up calls and currently
veto floating return recovery for the entire function.

A scratch change checked for competing writes while walking backward from
each exit to the last floating result. Four stripped bodies changed to
`Double`, including the shared getter at `0x10036ecd0` and
`LottieFramesPlayer.Tier.maxFPS` at `0x1002982d4`. Require evidence that
earlier integer values are dead or clobbered. Keep a negative test for a
mixed integer and floating result, an intervening call and disagreeing exits.

`VideoPlayback.progress` at `0x100265884` still fails in that experiment.
The zero path initializes `v0` with `movi.2d` at `0x1002658fc`. The other
path uses `fdiv` and `fminnm` on `d0`. Track these overlapping register
views. Preserve the positive-duration test, since replacing its negation
with `duration <= 0` changes the NaN path. Source results include zero for
NaN duration, 1 for NaN time with duration 5, and −0.2 for time −1 with
duration 5.

## 2. Distinguish shared getter implementations by their offset slots

The four `VoicePlayback` getters in `Digues/Chat/Voice/VoicePlayback.swift:13–16`
load a key path into `x0`, a field-offset slot address into `x1`, then
branch to one of two helpers. The helper retains the original receiver
from `x20`, performs the observation access, reads the offset and loads
the value. The shared implementation's first symbol is insufficient to
tell which property is being read.

| Property | Entry | Key path | Offset slot | Final load in helper |
| --- | --- | --- | --- | --- |
| `playing` | `0x10036e390` | `0x10157b690` | `0x101ce5830` | `ldrb w0` at `0x10036eb78` |
| `recording` | `0x10036eafc` | `0x10157b780` | `0x101ce5838` | Same byte load |
| `position` | `0x10036e3a4` | `0x10157b6b8` | `0x101ce5820` | `ldr d0` at `0x10036ed38` |
| `duration` | `0x10036ecbc` | `0x10157b6e0` | `0x101ce5828` | Same floating load |

Three experiments isolate what is missing.

1. Analyzing both helpers first with `af` left all four stripped wrappers
   returning 0. For `playing`, both builds have a single 20-byte block.
   Its last operation has `jump = 0x10036eb10`, even though the block
   itself has no jump edge to that other function.
2. Allowing `sym.func.<address>` in both
   [CallSiteAnalyzer](../src/analysis/CallSiteAnalyzer.ts) and
   [InstructionMapper](../src/structurer/InstructionMapper.ts) recovered
   the four tail calls and changed no other stripped body in this sample.
   The arguments now identify four distinct fields. The return types
   still read `Int32`. Keep the general name filter. Set `tailCall` in
   [IRBuilder](../src/analysis/IRBuilder.ts) only for a proven terminal
   branch to another function entry with no local successor. Test a
   branch to an internal block and a loop back-edge as counterexamples.
3. In the symbolized build `getNameAt` already returns
   `sym.Digues.VoicePlayback._playing.fieldOffset`. But
   [ExprMapper.nameForAddress](../src/structurer/ExprMapper.ts) prefers
   the long formatted flag, and [SymbolName](../src/utils/SymbolName.ts)
   shortens it to `closure.thunk`. Preferring the exact Swift field-offset
   name for matching flags recovered all four names plus `_messageID` and
   `_sender`. The helper and the property's optional result still need
   to be modeled separately.

**In stripped files use the Objective-C field record's address as a
lookup key.** The slots above contain zeros on disk. In `icj` the
Objective-C `var` record has the slot in `addr`, while the Swift property
record supplies the type. Join by qualified owner and exact field name.
[Radare2Client.loaderClassFacts](../src/r2/Radare2Client.ts) retains
`offset` but discards the slot address. Preserve both separately. The
Swift property record's own `addr` points into a field descriptor.
For fixed offsets, `RowEntrance` in
`Digues/Chat/History/HistoryMessageCell.swift:8–15` supplies useful
controls. `_avatarHidden`, `_fillHidden` and `_quoteTextHidden` live at
16, 17 and 19. Require owner evidence before naming any of these loads.

## 3. Recover raw values from the lookup, then match the enum

Each of the eight `init(rawValue:)` implementations moves the original
two string words to `x1,x2` and passes an outlined array in `x0`.
After `_findStringSwitchCase`, it compares the result with N and uses
`csel ... lo` to return the unsigned index when it is below N, otherwise N.
Here N is the nil tag for an optional payload-free enum. This establishes
the mapping of a table index to a result tag, including the failure case.
All eight listings instead show `_findStringSwitchCase("d", "d", "d")`.

| Enum | Initializer | Table in this release | N |
| --- | --- | --- | ---: |
| `ChatFolderColor` | `0x100883614` | `0x101ba4e90` | 7 |
| `ChatFolderIncludeCategory` | `0x10088365c` | `0x101ba4db8` | 6 |
| `ChatFolderExcludeCategory` | `0x1008836a4` | `0x101ba4d28` | 3 |
| `DiguesThemePreset` | `0x1008c8bb4` | `0x101ba7278` | 4 |
| `PeerInfoPane` | `0x1008db91c` | `0x101ba76f0` | 8 |
| `PowerFeature` | `0x10091175c` | `0x101ba9fa8` | 6 |
| `OpenAISpeechClient.RequestPayload.CodingKeys` | `0x10083b7f8` | `0x101ba2388` | 5 |
| `StickerPackInstall.Manifest.CodingKeys` | `0x10085fdb4` | `0x101ba3598` | 6 |

With relocations applied, both binaries yield **45 identical entries**.
The [earlier table layout](swift-digues-calls.md#4-use-the-consumers-swift-type-when-decoding-literals)
held for all eight arrays. Count at +16 equaled N and the capacity word
at +24 was 2N. Each 24-byte entry from +32 contained a pointer, byte
length and flags 2. Read exactly the validated byte length. The raw first
byte of the unrelocated array header is unrelated to the first string.

The case names from `icj` differ from two stored strings.

| Declaration relative to `Shared` | Input that succeeds | Returned case | Input that fails |
| --- | --- | --- | --- |
| `Settings/PowerSaving.swift:4–8` | `"animateStickers"` | `.stickerAnimations` | `"stickerAnimations"` |
| `Chat/OpenAISpeechClient.swift:12–15` | `"response_format"` | `.responseFormat` | `"responseFormat"` |

Use [swiftEnumCases](../src/semantics/SwiftLayout.ts) only after establishing
the owner and validating the return convention. In each build 184 reflected
enum records had fields with no type or offset. Thirteen had six cases.
In stripped code, a count match alone cannot identify the type. The names
in the script come from the symbolized twin. Without owner evidence,
preserve the verified strings and numeric result tags.

**A second lowering uses a byte table.** At `0x100891564`,
`MessageDeliveryStatus.init(coreState:)` subtracts 20, bounds the unsigned
index to 0 through 8 and does an indexed `ldrb` from `0x10159bc3a`.
The bytes are `00 05 05 05 04 05 02 05 03`. Both out-of-range values and
holes use tag 5. The case order in `Shared/Design/MessageDeliveryStatus.swift`
and the switch in `Shared/ChatList/ChatListDate.swift:31–42` confirm
20 → sending, 24 → failed, 26 → delivered, 28 → read and otherwise nil.
The declared `.sent` case is unreachable here. Preserve wrapping subtraction
before the unsigned range check to handle `Int.min`. Recover a bounded
data lookup separately from an indirect branch table.

## 4. Use aggregate signatures for CoreGraphics calls

In `Digues/Chat/History/HistoryMessageCell.swift:112–117`,
`validFlightRects` takes three rectangles. At `0x10022b9ec` the first two
occupy `d0…d3` and `d4…d7`. The third is loaded in two pairs at
`0x10022ba88` and `0x10022ba8c` from the incoming stack. A scalar-only
parameter allocator loses part of this third argument.

* Group the four floating components for each verified rectangle. Track
  the low Double through the `mov.16b` saves. Keep a complete overflowing
  aggregate on the stack, with the original frame-relative offsets.
* Give `CGRectInset` a four-component result. Each of the two calls to
  `CGRectContainsRect` consumes that result and a second rectangle.
  The listing evaluates each pair twice. Preserve the Bool in `w0`
  for its following `cbz`.
* The listing ends with `CGRectGetMidX(CGRectGetMaxX())`. The binary
  saves the bubble's maximum X, reloads the bounds, gets their midpoint
  and compares the two. For bounds from 0 to 100 and contained text,
  bubble endpoints 50, 51, 101 and 102 give false, true, true and false.
  This checks the strict midpoint comparison and the one-point inset.

## Radare2 changes and checks

| Local commit | Verified effect |
| --- | --- |
| `c2bc57311e` | Bounds indirect symbols by the pointer section and follows the actual section kind. Removed a false import at a Swift metadata address in the WheresMyBrowser fixture. |
| `e647b7e409` | Resolves an unnamed pointer relocation using the matching Mach-O import ordinal. The two builds originally disagreed on 1,763 field types. |
| `15cf677b85` | Reads Swift concurrency substitutions and actor annotations. All 82 fields previously misidentified as `Swift.UnicodeScalar` per build changed, including `VoicePlayback.clock`. |
| `3125b77918` | Expands word substitutions in imported nominal types. This recovers 52 fields of type `Observation.ObservationRegistrar` per build. |
| `57e16ec435` | Preserves a surrounding generic or optional at a single protocol argument. `VoiceRecordingTrim.preparation` now reads `Swift.Task<Foundation.URL, Swift.Error>?`. |

I compared Swift property records with nonzero type references by descriptor
address. All 4,739 matched across binaries by owner, name and type after
the fixes. Twelve per build still have a bare `?` type. Agreement across
builds cannot establish correctness by itself. I also checked against the
Swift declarations, Mach-O indirect symbols and the existing fixtures.

## Repeat the comparison

```sh
make
deno run --allow-read --allow-write --allow-run=r2 \
  test/scripts/compare-swift-digues.ts --metadata "$symbolized" "$stripped"
```

The [script](../test/scripts/compare-swift-digues.ts) checks the two hashes,
saves fresh listings and counts symptoms. With six import stubs analyzed
first, the 14 decimal stub calls disappeared while the eight incorrect
string triples remained. Omitting `--metadata` runs the previous sample.

For the table data use `r2 -NNq -e bin.relocs.apply=true` on each original
binary. Inspect `icj`, then `pxq 152 @ 0x101ba2388` for the five coding
keys and `p8 9 @ 0x10159bc3a` for the delivery lookup. For each string
entry read its byte count at its relocated pointer.

I ran 137 checks in a separate temporary Swift harness using extracted
declarations and function bodies, including all 45 raw values, invalid
inputs, delivery states, layout and playback edge cases. The harness
added `CaseIterable` to the two coding key enums. These checks exercise
the source. I compared the listings to disassembly without executing them.
