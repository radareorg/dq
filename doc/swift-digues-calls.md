# Digues Swift comparison 3 – calls and values across branches

The most useful first change is to **preserve the register value at the
time it was copied**. In `InlineQuery.parse`, the source checks the user's
text for a prefix. Both builds end up checking whether `"@"` starts with
`"@"`. This passes every count of jumps, flags and unsupported instructions
below. Treat the listings and the source examples as the correctness checks.

I compared 20 more ARM64 functions in the same [Digues release](swift-digues.md)
with the Swift pipeline at `fd3204f` (unchanged in `src/` since `b536fc4`).
The r2dq experiments below used separate scratch builds. The only production
change in this round was the radare2 Mach-O fix described in section 3.

| Across 20 functions per run | Symbols | Stripped | Stripped after analyzing 33 stubs |
| --- | ---: | ---: | ---: |
| Decimal calls to aligned import stubs | 0 | 75 | 0 |
| Parameter declarations named `argN` | 31 | 39 | 39 |
| References to `nf`, `vf`, `zf`, `cf` | 33 | 33 | 33 |
| Unresolved goto warnings | 21 | 21 | 21 |
| `reflow_unknown_effect` calls | 3 | 3 | 3 |
| Assignments from bare `CLZ` | 2 | 2 | 2 |
| Occurrences of `esil_value_` | 7 | 7 | 7 |

## Repeat the comparison

Use the original executables in symbolized and stripped order. The
[diagnostic script](../test/scripts/compare-swift-digues.ts) checks their
SHA-256 hashes, lists the 20 addresses and starts a fresh r2 process for each
column. It prints per-function counts and saves the annotated Swift listings
in a temporary directory. If no decimal stub calls remain, it skips the
third run. The script has no expected failure counts and is separate from
the [existing regression checks](../test/scripts/check-swift-digues.ts).

```sh
make
deno run --allow-read --allow-write --allow-run=r2 \
  test/scripts/compare-swift-digues.ts "$symbolized" "$stripped"
```

All app paths below are relative to `test-digues/source/Shared`. I also ran
47 checks in a temporary Swift harness using extracted source definitions.
Those establish the expected behavior of the source. The generated listings
were inspected against the ARM64 instructions and were not executed.

## 1. Keep a saved input distinct from a later literal

In `Chat/InlineSearch.swift:21–33`, the receiver of both `hasPrefix` and
`firstIndex` is the input text. At `0x1007f9798` and `0x1007f979c` its
two words move from `x1,x0` to `x19,x20`. The caller builds the prefix in
`w0,x1`, then copies the saved text into `x2,x3`. At `0x1007f97b0` the
backward scan finds `64, -2233785415175766016, x20, x19`. The snapshot
candidate repeats the two constants and wins. The string fold then renders
two copies of the prefix. The same thing happens with the space at
`0x1007f97c8`.

[ReachingDefsPass](../src/passes/ReachingDefsPass.ts) already marks entry
reads and reads frozen at an instruction. In
[CallSiteAnalyzer.chaseSnapshotValue](../src/analysis/CallSiteAnalyzer.ts)
I stopped chasing a register when `entry` was set or `readAt` was defined.
Otherwise a lookup in the current snapshot can substitute the new value
before `readsStaleRegister` sees the original read.

| Call | Current listing | Scratch build |
| --- | --- | --- |
| `parse`, `suggestions` | `hasPrefix("@", "@")` | `hasPrefix("@", arg1, arg2)` |
| `parse` | `firstIndex(" ", " ")` | `firstIndex(" ", arg1, arg2)` |
| `isLottieFile` at `0x1008342d8` | `hasSuffix(".tgs", ".tgs")` | `hasSuffix(".tgs", x20, x22)` |
| `initials` | `split(Int.max, 1, Int.max, 1)` | `split(Int.max, 1, x19, x20)` |

The same eight bodies changed in each build. The other four were
`isEmojiCharacter`, `isBotCommand`, `isLargeEmoji` and `EmojiCatalog.matches`.
These are intermediate results. The letters in the suffix still need to be
compared with the result of `lowercased()`, and `matches` still has a
suspect witness-table argument. Keep ordinary constant copy chains working.
Test a write through `w0` after saving `x0`, a saved call result followed by
another call, and a real case of identical arguments.

The source checks below distinguish a saved receiver from a literal or index.

| Source | Inputs and expected behavior |
| --- | --- |
| `Chat/InlineSearch.swift:29` | `"@"` suggests both kinds, `"@P"` suggests only `.pic`, and `"@p "` gives no suggestions. |
| `Design/AvatarPalette.swift:71–91` | `"1"` is not emoji, `"1️⃣"` is. Initials for `"  ada byron lovelace  "` are `"AL"`. For `"🌊 blue"` they are `"🌊"`. |
| `Chat/MessageLinks.swift:86` | `"  /hi"` is a bot command. `"x/hi"` is not. |
| `Chat/BubbleContentKind.swift:33` | Three wave emoji separated by spaces qualify for large display. Four do not. |

## 2. Evaluate each machine call once and preserve the exit value

In `../Digues/Settings/DataStorageView.swift:150`, `choices` returns the
original array for a missing or existing selection. Only a new value causes
an append and a sort. At `0x1009e4a68` there is one retain, then one
uniqueness check at `0x1009e4a6c`, `mov x19,x20`, and `tbnz w0`. The
listing repeats both calls in the condition. An extra retain can change
the uniqueness result.

[reuseSwiftBranchCalls](../src/semantics/SwiftValues.ts) handles a result
assigned immediately before an `if`. An independent scratch change also
handled a standalone call and crossed one plain register copy. It required
the same callee and identical nonempty instruction ranges. **Six bodies
changed per build**. Five needed a saved result and `EmojiCatalog.matches`
already had one.

| Caller | Instruction | Result to reuse |
| --- | --- | --- |
| `choices` | `0x1009e4a6c` | `swift_isUniquelyReferenced_nonNull_native` |
| `voteCount`, `voters` | `0x10092f718`, `0x10092ed78` | `_stringCompareWithSmolCheck` |
| `initials` | `0x1008ba4c0` | `isEmojiCharacter` |
| `isLargeEmoji` | `0x1007ad024` | `isWhitespace` |

Save the result where the original call ran, within the same loop iteration.
Require a dominating definition and no intervening clobber. Keep calls at
different addresses, on different paths or across intervening calls separate.
The experiments in sections 1 and 2 overlap and their counts cannot be added.

There is a separate exit bug in `Chat/MessageMarkup.swift:907`. When both
suffix checks fail, the listing sets `x19 = 0`, destroys the array, sets
`x19 = 1` and destroys it again. In the binary `tbz` at `0x10083433c`
selects the false assignment at `0x100834348`. The true path at
`0x100834340` skips that assignment. Both reach the same cleanup at
`0x10083434c`. Keep the two incoming values distinct until that join and
emit the shared cleanup once. Test two misses, all nil, a second filename
ending in `.TGS` and a matching MIME type.

## 3. Resolve stripped imports on demand

The 75 decimal calls occur in 12 functions. All 33 distinct targets are
aligned 12-byte entries in `__TEXT,__stubs` at `0x10154f24c` (size
`0x7890`). Running `af` just on those targets before the same 20 functions
removed all 75 decimal calls. For example, `4317330488("@", "@")` became
`Swift.String.hasPrefix("@", "@")`. Correct naming exposes the argument
error in section 1.

[Radare2Client.resolveThunkTarget](../src/r2/Radare2Client.ts) depends on
an analyzed function marked as a thunk. For an unanalyzed direct target in
a known stub section, check just that entry. Reuse the proof in
[transparentThunkTarget](../src/analysis/Thunk.ts) where possible. Here
`adrp x16`, `ldr x16,[x16,#offset]`, `br x16` select one exact relocation
slot. Resolve the name with `getRelocNameAt`, keep its mangling for signature
recovery and cache it per binary. Reject mismatched registers, argument
writes, partial entries and ambiguous slots. This avoids analyzing every
stub or changing the user's analysis database.

| Stub | Slot | Stripped import |
| --- | --- | --- |
| `0x101553c38` | `0x101cb86b8` | `$sSS9hasPrefixySbSSF` |
| `0x101553c44` | `0x101cb86c0` | `$sSS9hasSuffixySbSSF` |

I also decoded the slots for **all 2,572 stubs** and compared the names
in stripped `irj` against `xcrun llvm-objdump --macho --indirect-symbols`
on the symbolized executable, removing one leading underscore. One
`photosPicker` import outside the 33 lost its last five characters at
`0x101cb83f8`. The stripped binary still contained the full name.

Radare2 commit `03d34cace8` replaces fixed-size Mach-O relocation names
with file-owned pooled strings. The new regression separates two imports
sharing a 260-byte prefix. All 2,572 names now match, and 116 targeted
Mach-O tests passed. This fix is independent of stub discovery.

## 4. Use the consumer's Swift type when decoding literals

Two separate failures have small regression cases.

* **An array becomes one letter.** At `0x1007f9830`, `InlineQuery.parse`
  emits `_findStringSwitchCase("d", "d", "d")`. The first operand of
  `Swift._findStringSwitchCase(cases:string:)` is `[StaticString]`.
  Its address `0x101b9eef0` starts with a raw fixup word
  `0x8010000000000064`. Reading it as a C string produces `"d"`.
  Applying relocations removes that spelling but still repeats the address.
  The register experiment in section 1 removes the repeats but leaves the
  spurious `"d"`. The two errors need separate tests.
* **A nine-byte key loses a letter.** In
  `../Digues/Settings/DataStorageView.swift:102`, `mediaQualityTitle`
  renders `"Save Dat"` and a separate number. The two paths meet at
  `0x1009e41b4` for one `String.LocalizationValue.init`. The existing
  [small-string decoder](../src/semantics/SwiftABI.ts) returns `"Save Data"`
  from `0x7461442065766153, 0xe900000000000061` and `"Balanced"` from
  `0x6465636e616c6142, 0xe800000000000000`. Pair both words on each
  predecessor before attaching ASCII comments. Preserve the indirect
  result in `x8` and capture the final initializer arguments before
  `x19,x20` are restored in the epilogue.

For the array case, prevent [ExprMapper](../src/structurer/ExprMapper.ts)
and [IRBuilder](../src/analysis/IRBuilder.ts) from converting typed objects
to text solely on a successful string probe. In this release the object
has count 2 at +16 and capacity word 4 at +24. The 24-byte entries at +32
and +56 contain relocated pointers `0x101a77460` and `0x101a77464`, length
3 and flags 2. They point to `gif` and `pic`. Check the signature, read-only
storage, bounds, relocations and lengths before expanding such a table.
Keep the pointer if any check fails. The unsigned compare against 1 at
`0x1007f9840` rejects out-of-range results.

The success path returns the tag in `x0` and the query in `x1,x2`. Failure
clears all three. Returning just `x0` as `Int32` loses both the query and
the distinction between the first case and failure. Test `"@GIF  Foo"`
with a leading space in the query, `"@pic "` with an empty query, and nil
for `"@gif"` and `"@what Foo"`.

## 5. Forward untouched arguments without guessing the receiver

At `0x10092ebc4`, `PollState.percentage` calls `voteCount()` in the
listing. In `Webxdc/PollModel.swift:74–93`, both methods take the same
option ID. The guard reads the count via `self.votes` from `x20 + 0x58`
and leaves both words of the string in `x0,x1` intact.

[swiftCallableSignature](../src/semantics/SwiftABI.ts) skips instance
methods on value types because the receiver may follow the parameters.
[seedUntouchedEntryArguments](../src/analysis/CallSiteAnalyzer.ts) needs
arity evidence. **Keep the guard on complete signatures.** In a separate
five-function experiment, admitting structure methods recovered
`voteCount(arg1, arg2)` but also dropped the buffer operands of
`_consumeAndCreateNew` in `choices`. Record a known prefix of explicit
parameters separately from total arity. Require matching incoming values
with no intervening clobber and establish the receiver location independently.

A second example is `Chat/MessageReactors.swift:29–37`. At
`0x100836d04`, `avatars` calls `find()` and tests an undefined `w1`.
The key remains in `x0,x1`, the reaction count comes in `x2` and the
dictionary moves from `x3` to `x20`. The symbol at `0x100555408`
returns a bucket in `x0` and a found bit in `w1`. Model both outputs
from one call. Verify counts 0, 1, 3 and 4, missing keys and a mismatch
between the contact count and the reaction count.

## 6. Recover the dictionary loop before prettifying the poll methods

`voteCount` and `voters` account for 18 of 21 unresolved jumps and both
bare `CLZ` assignments. The iterator scans occupied dictionary buckets.
At `0x10092f6c0` and `0x10092f6c4`, `rbit x8,x27` followed by
`clz x8,x8` counts trailing zeros. The loop clears the lowest set bit
using `word & (word - 1)` at `0x10092f684` and `0x10092f688`.
The word index times 64 plus the bit number selects a bucket. The inner
string comparisons and `_stringCompareWithSmolCheck` can reach the same
success block at `0x10092f67c`. Each voter contributes at most one vote
per option, even when their selection has duplicates.

1. Model fixed-width counts in [the ESIL lifter](../src/r2/esil.ts).
   A raw ARM64 fixture `6803c0da0811c0da6803c05a0811c05a` with input 8
   gave 3 in radare2 for both 64-bit and 32-bit instruction pairs. r2dq
   loses the `rbit` loop in an unsupported ESIL `GOTO` and emits
   `x8 = CLZ`. Combine only matching-width, proven def-use pairs into
   `trailingZeroBitCount`. Test zero, the top bit and a live reversed
   intermediate. Preserve the separate trap in `voters`.
2. Preserve the original base of pre-indexed and overlapping loads.
   The seven `esil_value_` occurrences are three temporaries. For example,
   `ldp x9,x10,[x10,#48]` at `0x10092ed20` needs the old `x10` for both
   loads. Rename or inline only when the address stays valid.
3. Recover the bitmap loop and the inner early exit separately in
   [Structurer](../src/analysis/Structurer.ts). Check a duplicate selection,
   130 voters split 65/65, hidden voters in an anonymous poll, and public
   names sorted as `B 2` before `B 10`. For `percentage` check 0 for an
   empty poll and 13 for one of eight voters.

## Further regression cases

* **Indirect results and mutation.** `Webxdc/PollModel.swift:168`,
  `PollReducer.reduce` saves `x8` in `x19`, initializes 104 bytes and
  copies five pairs of vector registers per 160-byte payload.
  `apply` receives the payload at `sp+112` and the mutable state at
  `sp`. The exit copies all 104 bytes to the caller's storage. The
  listing ends with `return x0`. Track stack ranges passed by address,
  invalidate their previous values across an `inout` call and model the
  indirect return. Verify empty updates, a vote before creation and a
  vote after closing. `wireSummary` at line 122 is a smaller test of
  string mutation. Keep the two words of the destination live across
  `String.append` to distinguish `"2 votes"` from `"Final results · 1 vote"`.
* **Array result types.** In `choices` the listing returns
  `UnsafeMutablePointer<Void>`. Follow the array through the stack slot
  addressed by `x20` during append, the base/count pair at `0x1009e4a8c`
  and the signed less-than comparator at `0x100413710`. Infer a sorted
  array only on that path. With `[8, 2]`, nil and 8 preserve the order,
  while 3 produces `[2, 3, 8]`. An empty list with 0 produces `[0]`.
* **Signed input, unsigned index.** `Design/Theme.swift:329` and
  `Design/AvatarPalette.swift:45` use `id.magnitude % UInt(count)`.
  Recover the sign from `cmp` for `cneg mi`, then match `udiv` and
  `msub` on the same operands. Only emit Swift remainder on the nonempty
  path. Test `Int.min` and keep the empty-palette fallback distinct
  from the gradient's trap. The gradient returns two
  colors in `x0,x1`.
* **Floating-point conditions.** `Chat/LottieSticker.swift:148` alone
  accounts for 20 of the 33 raw flags. Track the conditional flag inputs
  and fallback NZCV values of `fccmp`, including unordered comparisons.
  Test each bound and NaN. In `Settings/PowerSaving.swift:50`, track the
  low lane of `s0` as a Float so the output stops applying an integer
  mask to it. Decode `0x42c80000` as 100. At battery level 0.125,
  thresholds 13 and 14 give false and true respectively. At level −1,
  thresholds 80 and 100 give false and true.
