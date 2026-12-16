# Swift decompilation on Digues

The [second comparison](swift-digues-followup.md) covers 22 more iOS functions
in both builds, the radare2 fixes, and proposed Swift regression cases.
The [third comparison](swift-digues-calls.md) covers 20 more functions,
experiments on call arguments and branch results, and a repeatable check
of import resolution in the stripped build.
The [fourth comparison](swift-digues-metadata.md) covers 28 more entry
points, including shared getters, enum initializers and CoreGraphics calls.
The [fifth comparison](swift-digues-async.md) follows 13 async functions
through 32 resumes and checks a way to locate them in stripped code.
The [sixth comparison](swift-digues-equality.md) covers 32 equality and
hashing entry points, executes recovered Swift and counts shared witnesses.
The [seventh comparison](swift-digues-witnesses.md) checks stripped
protocol metadata, tests 19 equality wrappers and traces getter results.
The [eighth comparison](swift-digues-getters.md) follows 100 getter records
to 45 bodies and checks recovered enum properties, copies and String calls.
The [ninth comparison](swift-digues-adi.md) checks jump tables and forwarded
getters in Digues and tests both Release and Debug builds of ADI.

## Results after the fixes

The follow-up at `6b0dabf` covers the same 44 Night functions and eight app
functions in each build. The numbered sections below describe the original
comparison at `43c4937`. In those sections, “current” means that baseline.

| Measure | Baseline | After fixes |
| --- | ---: | ---: |
| Night functions in an extension | 23 | 23 |
| Night parameters named `argN` | 26 | 24 |
| Night references to `nf`, `vf`, `zf` or `cf` | 6 | 0 |
| Night unresolved jumps | 6 | 0 |
| Unresolved jumps in the eight app functions, per build | 6 | 0 |
| Stripped functions with a spurious `error` parameter | 6 | 0 |

The [optional checker](../test/scripts/check-swift-digues.ts) runs the emitted
`isNight(minute:brightness:wasNight:)` with a receiver declaration. All 4,326
cases passed. These cover every minute of an overnight, daytime and zero-length
schedule, plus six checks for missing values, the threshold, the margin and
its upper bound. It also runs the emitted `total` against a simulated array
header. Empty, single-element, two-element and mixed-sign arrays all returned
the expected sum with one read per element, in order.

The app checks inspect generated text. They cover all three `shown` returns,
the unread accumulator, the power-saving case and negation, both schedule
predicates, the threshold margin, the playback getter and setter, and both
initializations of the indirect `Date` result. In both builds, the hour and
minute getters occur once each. The hour product survives the minute call.
The stripped build retains signature evidence for those imports through
their relocation slots. Its eight enclosing functions still have anonymous
names. Their ownership cannot be established from those imports.

Some output still uses register temporaries, pointer arithmetic and runtime
helpers. The tests do not establish that entire app functions compile or that
every source-level collection operation can be reconstructed.

Run from the repository root with the local Night corpus and Swift installed.
Append the symbolized and stripped Mach-O paths, in that order, to check the
same app release too. The script checks the Night executable hash and uses
the existing binaries. It leaves the archive untouched.

```sh
make
deno run --allow-read --allow-write --allow-run=r2,swift test/scripts/check-swift-digues.ts
```

## Baseline at 43c4937

Start with register identity and the values returned on each control-flow
path. For example, `NightRule.minute(of:)` should give 545 for 09:05. The
current return expression uses the minute twice, which would give 305 if the
minute getter supplies 5. A temporary build kept the two components separate.
The comparisons and scratch experiments below predate the fixes.

## What was compared

- The local `test-digues/plan/Night.swift` matches the ARM64 Mach-O executable
  `plan/night.s`. Its SHA-256 matches `decompiled/manifest.json`. I compared
  all 44 saved anycode outputs by address with a fresh build of r2dq
  `43c4937` using radare2 6.2.7 (`ee96b1ca1e`), `af` and `pdqe.lang=swift`.
- I also decompiled eight functions from the iOS release with symbols and at
  the same addresses in its stripped twin. The two `__TEXT,__text` sections
  have identical SHA-256 hashes. The source references below are relative to
  `test-digues/source/Shared/`. The app inlines the night decision into
  `AppearanceSettings.applyNightRule`. I found no separate `isNight` symbol
  there. The small example and the app have **different** `unread` functions.

| Observable in the 44 functions | Saved | Current |
| --- | ---: | ---: |
| Functions rendered in an `extension` | 0 | 23 |
| Parameters named `argN` | 47 | 26 |
| Occurrences of `nf`, `vf`, `zf` or `cf` as whole words | 15 | 6 |
| Functions with `esil_value_` or `reflow_esil_` | 2 | 0 |
| Commented `// goto` statements | 6 | 6 |

The counts measure presentation only. The archive used a different driver
and records no plugin revision. Most addresses belong to accessors,
witnesses and runtime helpers. Compare the source functions separately.

## 1. Keep integer and floating-point inputs distinct

At `0x100004150`, the saved `Night.Rule.is.minute.brightness.was` returned
`Int32` and used flag expressions. Current output recovers `isNight`, both
schedule predicates, the brightness comparison and one `return nil`. It still
declares eight parameters for three source parameters. In particular,
`arg7 < arg6` and `arg7 + d2` use the **same Double** for the schedule end
and the brightness threshold.

| Source value | Evidence in this function |
| --- | --- |
| `minute: Int` | `x0` compared with `x5` and `x6` |
| `brightness: Double?` | `x1` moved bitwise to `d1` after testing the tag in `w2` |
| `wasNight: Bool` | Bit zero of `w3` selects the margin |
| Value-type `self` | `w4` trigger, `x5` start, `x6` end, `d0` threshold |
| Scratch value | `d2` loaded from `0x100004930`, whose eight bytes decode to `0.03` |

`afv` reports `x0…x5, d0, d2`. The entry reads in `aeafj.I` include `x6` and
`d0` but exclude `d2`. In [IRBuilder](../src/analysis/IRBuilder.ts),
`extendArgsFromEsilInputs` starts filling integer registers at `fn.args.length`.
Eight entries obscure the missing seventh integer register. The debug trace
then shows `x6` becoming `arg7` in
[AstFixup.renameInputRegisters](../src/structurer/AstFixup.ts), whose
positional fallback picks the parameter explicitly stored in `d0`.

**Experiment.** Filling missing integer registers by name separated `arg7: Int64`
from `arg8: Double`. It also left a ninth argument for `d2`. For a production
fix, use [functionParameterForRegister](../src/analysis/FunctionParameterStorage.ts)
in both renaming and parameter-copy propagation. Reconcile weak guesses with
entry reads and writes per bank. Preserve exact signatures, forwarded parameters
and storage already covered by multiword arguments.

## 2. Keep the value computed at the original instruction

| Source and address | Current result | Evidence and proposed change |
| --- | --- | --- |
| `Array<Int>.total()` at `0x1000042b0` sums each element once | Tests the original array count against 1 on every iteration, then adds a further load after advancing the pointer | `subs x9, x9, 1` followed by `b.ne` tests the updated counter. The exit just returns `x0`. |
| `NightRule.minute(of:)` at `0x10090ed68` computes hour × 60 + minute | `((x8 << 6) - (x8 << 2)) + x8` uses the last `x8` for both components | The hour product is saved in `x19` at `0x10090ef0c`. The minute replaces `x8` before `adds x0, x19, x8`. |

[ConditionRecovery.resolvedSideExpr](../src/analysis/ConditionRecovery.ts)
scans up to eight earlier instructions and can pick the count load outside the
loop. For an adjacent equality test on an in-place subtraction with a live
destination, test the written result against zero. Keep signed and unsigned
ordering tests tied to the original operands and flags.

[InstructionMapper.findReturnExpr](../src/structurer/InstructionMapper.ts)
can expand a reaching-definition snapshot when the return is in a separate
block. That replays an earlier expression using registers that have since
changed. Check the recorded read site, aliases, calls and memory writes on
every path. If stability is unproven, keep the live result register or a
temporary at the producer. [ReachingDefsPass](../src/passes/ReachingDefsPass.ts)
already marks reads with `entry` and `readAt`. Carry that distinction through
expression mapping.

**Experiment.** Testing the updated counter and restricting that snapshot
fallback to constants yielded `while (x9 != 0)` and `return x0` in `total`.
The app's `minute` kept the product in `x19` and added the separate minute.
The existing `test/bin/swift/swift-loops-darwin-arm64` function `sumArray`
at `0x100000c5c` still skipped the decrement on `continue`. It is a useful
independent regression case.

## 3. Preserve all loop exits and flag consumers

| Function | What was lost | Where to investigate |
| --- | --- | --- |
| Example `unread` at `0x1000041cc` | Positive-element count. The emitted loop can store `x24` before loading the first element. | Entry jumps to `0x100004224`. Both append and skip paths reach the decrement at `0x10000421c`. |
| `ChatList/ChatListStore.swift`, `unread` at `0x1008b37d4` | Sum of unmuted chats' fresh counts. The load at `0x1008b3954` and addition at `0x1008b395c` disappear. | The loop already puts an unconditional jump before the addition. The trace first loses it at `inlineReturnRegions`. Setting `pdqe.inline.gotos=0` keeps the text behind the jump. Disabling loop analysis also exposes the addition. Neither restores the loop. |
| `Chat/PinnedCycle.swift`, `shown` at `0x10083f688` | Successful match and empty-array `nil`. Output returns the last index or zero. | Entry goes to `0x10083f6ac`, skipping the retry block. Preserve three returns at `0x10083f6c8`, `0x10083f6d4` and `0x10083f6e0`, including `w1` as the optional tag. |
| `Settings/NightRule.swift`, `applyNightRule` at `0x10090dcd4` | The schedule disappears and `!zf` selects a theme. | Both comparisons exist before `reduceToMeaningful`. At the join, `cmp w9, 0` precedes `mov w9, 1` and `cinc x9, x9, ne`. Preserve the comparison's old operand across the write. |

In [LoopSynthesizer](../src/structurer/LoopSynthesizer.ts), check the actual
entry, all exits and the updates on each back edge before replacing branches
with `continue`. Verify reachability before
[return-tail inlining](../src/structurer/IfElseSynthesizer.ts) prunes a region.
Keep unresolved transfers explicit in the AST and warn when Swift can only
show them as comments. Recover a plain loop first. Folding to `filter` or
`reduce` requires proof of the predicate, update and absence of other observable
uses of the resulting collection.

## 4. Use the Swift result type to select storage early

The threshold initializer at `0x100004144` is just `fmov d0, 0.25` and
`ret`. Both outputs say `return 0`. [FloatReturn](../src/semantics/FloatReturn.ts)
requires the convention name `arm64`, while radare2 reports `swift`.
Changing the convention temporarily exposed the bits as
`4598175219545276416 /* 0.25 */`. In `Chat/VoicePlaybackRate.swift`, the
getter at `0x10087083c` has the right `Double` signature but returns
`swift_release_x21(...)` despite a later `ldr d0, [x19, #16]`.

**Experiment.** Selecting FP storage for known Swift floating results,
allowing the ARM64 leaf analysis on this target and decoding the typed
constant produced `return 0.25` and a return of the field at `self + 16`.
Keep architecture and calling convention separate. Use the target byte order
for proven read-only FP loads. The same margin is at `0x101570888` in the
app. In `cycle()` at `0x1008708a4`, the output recovers `"playbackSpeed"`
but compares against the integer bits of `2.0` and loses the FP argument
copied from `v8` to `v0` before `setDouble:forKey:`.

## 5. Reassemble Swift values before rendering

- Extend [SwiftABI](../src/semantics/SwiftABI.ts) with a shared description
  of parameter, receiver and result storage. Keep payload and tag associated
  through calls and joins. The existing `swiftParameterParts` already gets
  the explicit `isNight` arguments right. Group `Double?` and `Int?` only
  when the pieces have a common origin. Decode `Bool?` values 0, 1 and 2
  through selects and copies in typed contexts. The current printer handles
  direct constants. Track the indirect result in `x8` for
  `NightRule.date(minute:)` at `0x10090e0a0`, currently printed as `Int32`.
- Use verified `icj` layouts. The example's fields are at 0, 8, 16 and 24.
  Its initializer at `0x100004498` fills `w0, w1, w2, d0` with
  `2, 1320, 420, 0.25`. Current output returns only 2. The app adds
  `applied` at 32. Never transfer one layout to the other. Preserve symbol
  aliases too. Eight symbols share the bare `ret` at `0x10000414c`.
- Key Swift metadata by qualified name. Among 1,145 Swift `icj` records in
  the symbolized app, 38 final name components refer to multiple qualified
  types, including four `Mode` types. [loaderClassFacts](../src/r2/Radare2Client.ts)
  currently merges by final component. All eight stripped functions lose
  their method names, and six gain an `error` parameter. Stripped metadata
  retains many type and case names but lacks the observed struct offsets.
  Require independent evidence for ownership, offsets and error-register use.
- `Settings/PowerSaving.swift` at `0x10091034c` retains `Set.contains`,
  a check against 5 and a negated byte at offset 24. With verified
  `PowerFeature` tags and receiver aliases, those last two tests become
  `.backgroundUpdates` and `!isActive`. Model register-specific ARC helpers
  before call folding so a release never supplies a fabricated result.
- Track metadata and witness loads per definition using the existing
  [witness offsets](../src/semantics/SwiftRuntime.ts). In `minute(of:)`,
  `x27` holds the `Calendar.Component` witness table, then its entry at
  offset 104. Two indirect calls use that entry. A single type for every
  write to `x27` cannot express this change.

## Regression checks

The unmodified build passed 16 focused unit files and nine Swift-related
integration specs. The expected results below come from the source.
The follow-up above distinguishes runtime checks from output checks.

| Case | Expected result |
| --- | --- |
| 22:00–07:00 schedule at 1319, 1320, 419, 420 minutes | `false, true, true, false`. Equal start and end always gives `false`. |
| Threshold 0.4, brightness 0.41, previous state off then on | `false` then `true`. Missing brightness under that trigger gives `nil`. |
| Example `total` on `[]`, `[5]`, `[1, 2]` | 0, 5, 3 with exactly one load per element and checked addition |
| Example `unread` and existing `sumArray` on `[3, -1, 0, 4]` | 2 and 7 respectively, advancing even on skipped elements |
| App `unread` with archive, muted chat, two unmuted chats with 3 and 4 fresh messages | 7 |
| `shown` with ID 2 or 9 in `[1, 2, 3]`, then empty input | 1, 2, `nil` |
| Hour 9 and minute 5 | 545, with each getter evaluated once |

## Reproduce

The local corpus is optional and outside the normal test suite. Run from
the repository root. The following commands build only the plugin.

```sh
make
night=test-digues/plan/night.s
r2 -NN -e scr.color=0 -i r2dq.r2.js -qc \
  'af @ 0x100004150; afv @ 0x100004150; aeafj @ 0x100004150; icj; pdqe.lang=swift; pdq @ 0x100004150' "$night"
```

To regenerate all 44 bodies without touching the archive, analyze the
addresses before decompiling. The initial interleaved `af` and `pdq` run
logged a missing function at `0x1000044cc` while emitting all 44 functions.
Analyzing them first eliminated the diagnostic and changed only a thunk
comment. Applying relocations alone left the output unchanged.

```sh
out=$(mktemp -d)
{
  echo 'pdqe.lang=swift; pdqe.color=false'
  find test-digues/decompiled/arm64/night.s -name '*.pdq.c' |
    sed -E 's|.*/(0x[0-9a-f]+)_.*|\1|' | sort -u |
    awk '{ print "af @ " $1; addr[NR]=$1 }
         END { for (i=1; i<=NR; i++) print "?e BEGIN-" addr[i] "; pdq @ " addr[i] "; ?e END-" addr[i] }'
} > "$out/night.r2"
r2 -NN -e scr.color=0 -e bin.relocs.apply=true -i r2dq.r2.js \
  -qi "$out/night.r2" "$night" > "$out/night.out"
echo "$out/night.out"
```

Use `pdqe.debug=debug` to inspect the stages. For another app build, resolve
addresses again with `nm -n` and `xcrun swift-demangle --compact`. Keep the
local Digues files optional. Small synthetic IR tests and the existing
`swift-loops-darwin-arm64` fixture can cover the shared code in CI.
