# Digues follow-up on Swift values and control flow

I compared 22 additional functions from the same [Digues release](swift-digues.md)
with fresh ARM64 `pdq` output at the same addresses in the symbolized and
stripped executables. Both runs used the Swift sources of r2dq at `b536fc4`.
Paths to app sources below are relative to `test-digues/source/Shared`.

**Start with value recovery.** The current output can name a settings key that
doesn't exist, return the video flag in place of a size, or call the wrong
protocol conformance. All three can happen without a single unresolved jump.
The proposed r2dq changes below are unimplemented. The radare2 fixes are
already in the local checkout.

| Observation across the 22 functions | With symbols | Stripped |
| --- | ---: | ---: |
| Bodies emitted after the radare2 fixes | 22 | 22 |
| Functions containing raw condition flags | 5 | 5 |
| Total occurrences of `nf`, `vf`, `zf`, `cf` | 30 | 30 |
| Functions with unresolved goto warnings | 4 | 4 |
| Total unresolved goto warnings | 14 | 14 |
| Functions with ESIL placeholders | 0 | 0 |
| Calls printed as `Digues.DiguesApp.App.witnessTable()` | 8 | 0 |

These are text counts. I also traced instructions and ran 14 inputs through
isolated original Swift source functions. The values in the tables below are
reference results. I did not execute the 44 new decompiled bodies.

## What changed in radare2

- **Sparse functions** (`30d5fe4b08`). In the stripped binary, analyzing
  `BubbleFormat.duration(Int)` at `0x10081a2a4` included a 12-byte stub at
  `0x101553a4c`. The five blocks contained 352 bytes. The gap after
  `0x10081a3f8` was 13,866,580 bytes. `aeafj` decoded the gap too, including
  unrelated register accesses. An isolated `pdq` exceeded 35 seconds before
  the change. With block-only scanning, `aeafj` took 1.1 ms and a fresh
  `pdq` took 3.73 s in one local run. These are different commands.
  The regression test keeps an unrelated move between two blocks and
  checks that the second block can still use the first block's definition.
- **Analysis order** (`6b115d6c86`). In a fresh session, `af @ 0x10090a184`
  found no switch bound. Running `af @ 0x1008be7d4` first let its comparison
  with 1 create a single case at `0x10090a1d8` in the icon getter. That
  case immediately returned the preloaded string. The resulting
  `return "Default"` looked plausible for every input. Comparison state
  now belongs to one function walk. Only the icon getter's text changed
  in each 22-function run after this second fix. It now ends in an
  unresolved `(*x10)()` and `return 0` in both builds.
- **Follow-up checks** (`edbe9d9ec6`, `1f4d33ee21`). Plain `ao` now agrees
  with `aoj` on signed stack deltas. The ARM64 Swift jump-table fixture
  uses the current Foundation initializer and getter names. Its instructions
  and case targets are unchanged.
- **High product** (`9ebc95720d`). The ARM64 `umulh x8,x8,x9` at
  `0x10081a304` used `L*,SWAP,x8,=`. ESIL pushed the high product
  followed by the low product. The swap left the unused low word on
  the stack, which became `esil_value_10081a304_0`. Discarding that
  word with `POP` removed the placeholder in both builds. A test with
  `0x8000000000000001` times 2 checks that no extra 2 remains and
  that the unsigned and signed high results are 1 and −1 respectively.
  The optional Vector35 test was skipped in this build.

## 1. Assemble strings from reaching definitions

In `Settings/PowerSaving.swift:4–8,37–43`, the subscript setter persists
`feature.rawValue`. At `0x100910fc8` the output includes **`"animateSGifs"`**
for tag 1. The source says `"autoplayGifs"`. The machine code makes the
correct pairing recoverable.

| Predicate at `0x1009111bc` | Low word selected at `0x1009111ec` | High word selected at `0x1009111f0` | Key |
| --- | --- | --- | --- |
| `w24 == 1` | `x8` carries `autoplay` | `x12` carries `Gifs` and length 12 | `autoplayGifs` |
| Other arm of the same selects | `x14` carries `animateS` | `x13` carries `tickers` and length 15 | `animateStickers` |

Later selects handle the remaining tags. In particular, tag 0 reuses
`autoplay` with a different high word to form `autoplayVideos`.

[IRBuilder.coalesceSmallStringHalves](../src/analysis/IRBuilder.ts)
pairs constants less than 128 bytes apart and relabels both. The nearer
low word can belong to a different branch. The existing
[SwiftABI decoder](../src/semantics/SwiftABI.ts) produces the correct value
from `0x79616c706f747561` and `0xec00000073666947`. Changing just the first
word to `0x536574616d696e61` reproduces the invented key.

Recover the pair at the consumer, while both words still have definitions.
Reuse `lowerSwiftSmallStringValue` for matching predicates and align the
true and false arms. Keep undecided words separate when predicates differ
or a register is overwritten. Test the three keys above, a clobber and a
mismatched predicate. For the longer keys, validate the length and backing
storage separately. The bytes at `0x101a6ea60` and `0x101a6ea40` read
`interfaceEffects` and `backgroundUpdates`.

## 2. Keep the whole Swift result live

The demangler already recognizes several types that disappear downstream.
[swiftParameterParts](../src/semantics/SwiftABI.ts) stops at an unknown
layout. `swiftABIReturnWordCount` only gives `String` multiple words.
Use a target-specific description of the result registers, types and
optional representation before [return scanning](../src/structurer/InstructionMapper.ts)
and [temporary propagation](../src/structurer/AstFixup.ts).

| Function | What survives in the binary | Failure in the output with symbols |
| --- | --- | --- |
| `MediaSizing.size` at `0x10081a9a0` | Input size in `d0,d1`, video flag in `w0`, width limit in `d2`. Output size in `d0,d1`. | `-> Int64` and `return arg1` return the flag. Stripped output returns only `d0`. |
| `VoiceRecordingTrim.selection.get` at `0x100870ff8` | `ldp d0,d1,[x8]` at `0x10087106c` loads both bounds of `ClosedRange<Double>`. | Both loads appear before `propagateRegisterTemporaries`. The final `Int32` return uses the observation call instead. |
| `ChatListStore.error.get` at `0x1008a1d00` | The pair at `0x1008a1d68` is copied into `x0,x1` after the retain. | `String?` becomes a single `UInt64`. |
| `AppIconChoice.alternateName` at `0x100909e68` | The primary icon has no alternate name. Other cases append a raw value to `"AppIcon"`. | A nonoptional `String` function returns `0` on the nil path. |

Start with verified ARM64 layouts for `CGSize`, `ClosedRange<Double>` and
`String?`. Include the high word on every exit. Keep an unknown layout
unresolved when evidence is missing. In the stripped case two live floating
registers alone cannot distinguish a size from a range.

**Accessor signatures need their own lowering.** At `0x100910fc8` the
emitted setter takes `PowerFeature` first and returns `Bool`. The machine
code tests `w0` as `newValue` and saves `x1` as the feature. Derive a
void setter with the new value followed by the subscript indices. Preserve
the implicit receiver. Keep the getter at `0x100910f20` returning the
negation of membership. The range setter at `0x1008724c4` similarly
takes two floating components and has no result. Recover a missing property
type from a matched getter only when the owner and property agree.

Also test an enum followed by a labeled scalar. `VoiceRecordingTrim.move`
at `0x100871df8` loses `to:`, and `AppearanceSettings.setAutoNightMode`
at `0x10090df98` loses `currentlyDark:`. Preserve the source labels and
advance the register assignment only when the enum layout is known.

## 3. Recover conditional floating comparisons before simplifying branches

`Chat/VoiceRecordingGesture.swift:9–23` accounts for 25 of the 30 raw
flags per build. The distance arrives in `d0,d1`. Here the optional velocity
uses `x0,x1` for component bits and `w2` for the tag. The present path
moves the bits into `d4,d5`. The three return tags are 0 for cancel, 1 for
lock and 2 for nil.

At `0x100870dd4`, `fcmp d0,d2` compares left with 150. The following
`fccmp d1,d0,#0,gt` compares up with left only when left exceeds 150.
Otherwise it supplies zero flags. The subsequent `b.mi` therefore means
`left > 150 && up < left`. The decompiler emits `if (nf != 0)`.
The `fccmp` at `0x100870e7c` uses fallback flags **2** and branches on
`ls`. A rewrite that always treats the fallback as zero would change this path.

[ConditionRecovery.isFloatCompare](../src/analysis/ConditionRecovery.ts)
currently recognizes `fcmp` and `fcmpe`. Model `fccmp` as a choice between
the comparison's NZCV flags and the immediate flags under the incoming
condition. Evaluate the actual consumer on both arms, including unordered
floating inputs. Keep the condition alive across flag-preserving moves.
Also cover the range setter at `0x1008724f4`, where two comparisons
followed by `b.eq` check equality of **both** bounds.

In `Chat/MediaSizing.swift:29–39`, follow the two `cset` results through
`tst` and the paired `fcsel` instructions at `0x10081a9c0` and
`0x10081a9cc`. This restores the 300 by 200 fallback before division.
One later comparison currently uses `4645040803167600640` for 360.0.
Interpret bits at the typed `fmov` use. Track each definition of `d4`
separately so the fitted height never reads an uninitialized temporary.

| Reference input | Original Swift result |
| --- | --- |
| Size 0 by 0, photo, max width 300 | 300 by 200 |
| Size 100 by 400, video, max width 300 | 170 by 360 |
| Distance (−150, 0), (−151, 0), (−151, −151), (−110, −110), all without velocity | nil, cancel, lock, nil |
| Distance (0, 0), velocity (−401, −401) | lock |
| Distance (−101, 0), (0, −61), both with zero velocity | cancel, lock |

## 4. Resolve merged witness accessors at the call

At `0x10000736c`, `nm -n` lists **151** merged lazy witness accessor
symbols, including 93 matching the Digues mangling filter. Choosing one by
address produces eight calls to `Digues.DiguesApp.App.witnessTable()` across
the three trim functions and the `ChatListStore` getters for `isLoaded`,
`error` and `unread`. The stripped selection getter retains all three
arguments to its unnamed helper.

For the call at `0x100871044`, the symbolized binary identifies the actual
arguments unambiguously.

| Register | Address | Symbol evidence |
| --- | --- | --- |
| `x0` | `0x101cdf3b0` | Witness cache for `VoiceRecordingTrim : Observation.Observable` |
| `x1` | `0x1008734ec` | Type metadata accessor for `VoiceRecordingTrim` |
| `x2` | `0x10159a298` | Conformance descriptor for that type and protocol |

A second shared helper at `0x1000322b0` has 133 symbols.
`BubbleFormat.compactCount` prints `Swift.Array.Sequence.witnessTable()`
at `0x10081a948`. Its cache at `0x101cd9b60` explicitly names
`Foundation.IntegerFormatStyle<Swift.Int>` and `Foundation.FormatStyle`.

In [IRBuilder.attachCallTarget](../src/analysis/IRBuilder.ts), keep the
candidate names until argument data flow can narrow them. If ambiguous,
retain a neutral helper and its arguments. Test both alias orders and
absent metadata. Independently, the key path at `0x100871054` comes from
the `x21` definition after `swift_getKeyPath`. The current output uses
the incoming register saved to the stack in the prologue. Exclude the
save and restore pair from source variable substitution.

## 5. Bound Swift enum switches and keep shared tails

For `Settings/AppIconChoice.swift:4–46`, `icj` exposes the 15 cases in
declaration order. Both getters load a byte from a table and branch to
`base + 4 * table[tag]`. I read the bytes, followed the direct branches
and decoded the two string words with `decodeSwiftSmallString`. **All 15
raw values and all 15 localization keys matched the source by tag.**

| Getter | Byte table | Branch base | Table bytes in hex |
| --- | --- | --- | --- |
| `rawValue` | `0x1015a02f7` | `0x10090a1b8` | `08001d220e2b34263d183909133004` |
| `title` | `0x1015a02e8` | `0x100909fac` | `003f313525434b39562d511e294705` |

[SwitchRecoveryPass.detectArm64ByteJumpTable](../src/passes/SwitchRecoveryPass.ts)
requires a preceding bound and a data reference on `ldrb`. Neither is
present here. Trace the table pointer through `adrp` and `add`. Require
a proven association between the receiver and a dense, payload-free enum
before using its case count. A mask of 255 only establishes a byte index.
Validate the complete read-only table and every aligned executable target
before adding edges. Leave an explicit indirect branch if evidence is
incomplete, especially in the stripped build.

Carry incoming definitions into each target. Tag 0 goes straight to
`ret` with `"Default"` already in `x0,x1`. Tag 1 starts at the base
with `"Aqua"`. Tag 14 starts four instructions later with `"Minai"`.
For `title`, preserve shared initialization and the indirect output in
`x8`. A separate four-way control case is `AutoNightMode.title` at
`0x10090dddc`. Its `Scheduled` and `Off` arms merge at `0x10090df54`.
The emitted code loses `Scheduled` and has three unresolved gotos.
Merge the two string words per predecessor before emitting the shared call.

## 6. Follow direct tail calls and implicit string operands

- `Design/Theme.swift:5–19` gives two controls. The emitted `id` and
  `isDark` expressions agree for the four valid tags. The entire
  `rawValue` body at `0x1008cd384` is a direct branch to `id` at
  `0x1008be7d4`, yet the output calls `reflow_control_indirect_jump`.
  Preserve the optimized direction and check the target by address.
  Reconstructing the source spelling of `id` as well could create recursion.
- In `Chat/MediaSizing.swift:56–63`, the Double duration overload branches
  to the Int overload at `0x10081a458` and `0x10081a460`. It emits
  unresolved gotos and `return 0`. Use a terminal direct branch to a
  distinct function entry, compatible result storage and a restored frame
  as evidence. Match overloads by address and signature. Keep in-function
  branches as CFG edges.
- The Int overload ends at `0x10081a3f4` with a branch to a format
  initializer stub. Both paths print `closure.thunk(x0, x1)`. The format
  occupies two words. The array in `x2` has two or three elements with a
  40-byte stride. Check the count, Int metadata, witness and value stores
  at offsets 32, 72 and, for hours, 112 before lifting the variadic call.
  The hours path still emits `(x8 * x9) >> 64` on 64-bit operands.
  Preserve the 128-bit product from the IR with Swift's
  `multipliedFullWidth(by:).high`. I checked the unsigned sequence
  against integer division by 3600 at 3600, 3601, 7199, 7200 and 1,000,000,000.
- `App/ShareSuggestions.swift:18` preserves both parameter labels but
  reads neither in the emitted body. At `0x10079b024` and `0x10079b074`
  successive stores put the two integers in the same `sp+8` slot. The
  implicit receiver `x20` points there for each description call and
  to `sp+16` for each append. Track slot versions and mutable receivers
  before folding interpolation. Verify the return reads the final buffer.

| Reference input | Original Swift result |
| --- | --- |
| `duration(seconds:)` on 59.9, 3600.0, NaN and −1.0 | `0:59`, `1:00:00`, `0:00`, `0:00` |
| `group(accountId: 42, chatId: 7)` | `account-42-chat-7` |

## Reproducing the comparison

Use the existing Mach-O executables. The SHA-256 digests for these exact
addresses are `d5b7a2dfc2da5af13c2b907e7529cd0891ecdc2feb28b924e075f46f24375ff9`
with symbols and `3e6f6d588ef0eb15fc5fd09da9152d5963d13c4996187791b03d283878714cc2`
stripped. Set `sym` and `strip` to the corresponding paths. From the
repository root, build the plugin and run each batch in a fresh process.
The order intentionally puts the theme getter before the icon getter.

```sh
make
out=$(mktemp -d)
{
  echo 'pdqe.lang=swift; pdqe.color=false'
  for addr in \
    10081a9a0 100870da0 100870ff8 100871df8 1008724c4 \
    1008be7b8 1008be7d4 1008cd384 10090a184 100909e68 \
    100909ed0 10090dddc 10079afd0 10081a2a4 10081a3f8 \
    10081a5fc 100910f20 100910fc8 1008a1c80 1008a1d00 \
    1008a1d90 10090df98
  do
    echo "?e BEGIN-0x$addr; af @ 0x$addr; ?t pdq @ 0x$addr; ?e END-0x$addr"
  done
} > "$out/compare.r2"
r2 -NN -e scr.color=0 -i r2dq.r2.js -qi "$out/compare.r2" "$sym" > "$out/sym.out"
r2 -NN -e scr.color=0 -i r2dq.r2.js -qi "$out/compare.r2" "$strip" > "$out/strip.out"
grep -c '^END-' "$out/"*.out
echo "$out"
```

For another release, resolve addresses with `nm -n` and
`xcrun swift-demangle --compact`. Keep all names at a shared address.
For regression coverage, use small synthetic tests in CI and keep the
Digues inputs optional. The [existing checker](../test/scripts/check-swift-digues.ts)
covers the earlier 44 Night functions and eight app functions per build
separately.
