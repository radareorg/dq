# Digues Swift comparison 6 – equality and hashing

I compared 32 ARM64 entry points against the code in `test-digues/source`
on the same [two iOS builds](swift-digues.md). The sample includes shared
implementations, wrappers and hash functions. It does not represent 32
independent Swift declarations. The baseline was r2dq `4f08ac1` with
radare2 `939134923a`.

**Recover the full comparison before naming the fields.** Two fixes
changed four bodies in each build. The other 28 listings were identical.
The strongest remaining lead is to give a verified forwarding function
the signature of its target. I tested that separately below.

| Source and address | Before | After `033e29e` and `a5ddfeb` |
| --- | --- | --- |
| `Digues/Settings/DataStorageView.swift:282` – `StorageUsage` derived equality at `0x1009e0eb8` | Tests only `zf` | Tests all six 64-bit words |
| `Shared/Design/BubbleShape.swift:64` – `BubbleCornerRadii` at `0x1008bb098` | Tests `zf` and the last corner | Three comparisons guard the fourth |
| `Digues/Chat/Bubbles/BubbleSupport.swift:61` – `ReactionFooterPacking.Result` at `0x10012f7e0` | Tests `zf` after array equality | Tests both coordinates of `meta` before `size`, with floating loads for all four components |
| `Digues/Info/PeerInfoScreen.swift:269` – `PhotoRequest` at `0x1005cdf78` | Two paths compare width as unsigned words | All three paths compare floating values |

Raw flag mentions fell from 19 to 16 per build, including all three
`zf` occurrences. The counts of unresolved goto warnings stayed at 33
with symbols and 34 stripped. The width error had no visible flag or
jump warning.

## What the two fixes establish

* The positive control at `0x1002b3af0` already compares two words.
  Seven symbols share that address, including `LocationSharing.ChatKey`
  and `WebxdcStore.Key`. The two fields mean account and chat in one
  type, account and message in the other.
* `StorageUsage` compares `media`, `voice`, `files`, `apps`, `messages`
  and `cache`. Its computed `total` contributes no seventh word. The
  six loads per side feed one `cmp`, five `ccmp` and a `cset`.
  [ConditionRecovery](../src/analysis/ConditionRecovery.ts) checks
  that each conditional compare runs on equality and clears Z when
  skipped. An equality consumer then requires every pair to match.
  A mismatch consumer takes the first difference. The floating variant
  uses `fcmp` and `fccmp`. The recognizer requires adjacent instructions
  and checks block boundaries when the CFG is available.
* In `PhotoRequest` the optional path takes two words and the width
  starts at byte 16. The instructions load `d8` and `d9` and compare
  them at `0x1005cdfc0`. After register substitution two paths had
  `arg1[2] == arg2[2]` through `UInt64` pointers. For the nil path the
  source accepts opposite signed zeros and rejects two identical NaNs.
  Word equality gets both answers wrong. The
  [Swift renderer](../src/codegen/SwiftCodeGenerator.ts) now uses
  `Double(bitPattern: arg1[2])` and the matching read on the other
  side. It also handles same-width `Float` loads. The optional path's
  integer words and native `Double` pointers keep their original form.

The [executable checks](../test/scripts/digues-swift-equality.ts) passed
in each build. They run the two complete equality bodies as renamed free
functions, preserving their parameters and return types. Swift synthesizes
the reference comparisons from the original stored fields. The 64 storage
inputs cover every subset of changed fields. The 32 radius inputs cover
all 16 subsets and four floating-point edge cases at each corner.
Another 18 checks exercise the three printed width predicates on six pairs
of inputs. These isolate the width comparison. The complete photo method
still prints a duplicate String helper call and does not compile as Swift.

## Next target – transfer signatures across transparent witnesses

I counted raw `nm` text symbols for Digues conformances ending in
`SQAASQ2eeoiySbx_xtFZTW`, excluding two merged `TWTm` aliases. The
stripped and symbolized text bytes match. Following only an unconditional
`b` in the first instruction gives the following counts.

| First instruction path | Symbols | Distinct starting addresses |
| --- | ---: | ---: |
| No direct branch | 179 | 105 |
| One branch | 108 | 18 |
| Two branches | 4 | 1 |
| Total | 291 | 124 |

These paths end at 122 distinct addresses. Two examples explain the
difference between symbols, wrappers and implementations.

* `0x100054768` forwards 91 Digues symbols to `0x10004cec8` which has
  another 44. There are 135 Digues names for one byte comparison. The
  displayed alias counts of 110 and 52 also include other modules.
* `0x100925c08` branches to `0x10091cb20`, then to `0x1008597a8`.
  `PollOption(id, text)`, `PollVoter(id, name)`, `Candidate(domain, note)`
  and `RelayQR(qr, label)` reach the same two-String implementation as
  `ChatmailRelay(domain, location)` and `StickerPackInstall.Item(path, fileName)`.
  Keep the original conformance at the call site. Copying one target
  owner's field names across aliases would assign the wrong semantics.

Running `af` on all three targets first kept both outer jumps unresolved.
[Radare2Client](../src/r2/Radare2Client.ts) found the chains. The target
signatures lacked a return type, so [IRBuilder](../src/analysis/IRBuilder.ts)
kept its guard against forwarding an unknown argument list. In a separate
r2 session I analyzed all five addresses, then supplied only these
target signatures before the first `pdq`.

```text
s 0x10004cec8
afs bool eqByte(uint8_t *lhs, uint8_t *rhs)
s 0x1008597a8
afs bool eqStrings(uint64_t *lhs, uint64_t *rhs)
pdq @ 0x100054768
pdq @ 0x100925c08
pdq @ 0x10091cb20
```

Both builds printed `return eqByte(lhs, rhs)` and two
`return eqStrings(lhs, rhs)` calls. Those names and prototypes were
manually supplied for the experiment. The ordinary comparison uses no
overrides. Next, infer a two-input Boolean summary from the target's
reads and all return paths. Check the protocol requirement when present,
retain the wrapper's aliases and apply the existing convention, cycle and
variadic checks. A constant `true` at `0x100071e90` is a negative control.
The same address implements empty-type equality and a gesture delegate
method. A constant result says nothing about arity or owner.

## Where a forwarding rule would be wrong

* **Hash inputs.** `BubbleCornerRadii.hash(into:)` at `0x1008bb02c` loads
  four doubles from the receiver and branches to `0x1008baef4`. Its
  wrapper still has an unresolved jump. The implementation normalizes
  signed zero with four floating selects before combining the bit
  patterns. This agrees with the equality check on opposite signed
  zeros. Keep the four values in order and track the switch of `x20`
  from the receiver to the hasher. Test equal values for equal hashes
  in one run without expecting a specific numeric hash.
* **Argument reshaping.** At `0x1009dafd4` the storage witness copies
  two 48-byte records to the stack before calling the derived body.
  Track paired vector stores and stack ranges before eliding copies.
  `ChatScreenContent.PhotoRequest` at `0x1003fb1e8` moves six integer
  words and two floating values into argument registers. The symbolized
  call drops both widths. The stripped wrapper returns zero. This type
  also has an account ID, unlike its peer-screen namesake.
* **Case and payload.** `ChatListSearchRowID` has five independent
  cases with integer payloads. Its witness at `0x1004c79ec` loads byte
  tags at offset 8 and forwards four values to `0x1004ca660`. Equality
  tests both tag and payload. Hashing at `0x1004c7958` combines the tag
  first. Use the byte load and the derived body's low-byte masks to
  constrain the tag width. A whole-word read could consume padding.
  `ComposerMode` at `0x1007ec5f4` compares only the message IDs within
  matching cases. `ChatListStore.Row` at `0x1008b24f0` explicitly selects
  twelve chat fields or two archive counts. Neither supports synthesizing
  equality over every stored field.
* **Optional payloads.** The thirteen unresolved jumps in `PendingChat`
  at `0x10076f714` and five in `PendingWebxdc` at `0x10076f330` make
  up 18 warnings in each build. First recover the common true and false
  exits. The byte at offset 24 gates an optional integer. The word at
  offset 48 distinguishes absent webxdc (1) from a present webxdc with
  nil href (0). Check the nested message ID before comparing hrefs.
  Keep the String fallback when the raw words differ. The source accepts
  composed and decomposed forms of the same text.
* **SIMD reduction.** `ProfileCardPose` at `0x10061e8c0` compares
  `offset` and `anchor` with two `fcmeq.2d` instructions, then packs
  the masks with `uzp1` and `xtn` before `uminv`. The output assigns
  to the literal `65535` four times. In this radare2 build the first
  three operation kinds lack ESIL. Require lane provenance and all
  four equality masks before replacing the reduction with a conjunction.
  Preserve the final scalar comparison of `travel`.

I also ran source-only checks in Swift. They covered all 25 pairs of
search-row cases with equal and unequal payloads, canonically equivalent
Strings, nil versus empty paths and the two levels of optional webxdc
state. For `ComposerMode` I used a stand-in message with an ID and text.
Changing text alone preserved equality while switching cases changed it.
These checks establish expected behavior for future decompiler tests.

## Repeat the comparison

```sh
make
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/compare-swift-digues.ts --equality "$symbolized" "$stripped"
```

The [driver](../test/scripts/compare-swift-digues.ts) verifies the release
hashes and saves the listings and Swift checks in a temporary directory.
A third listing after analyzing the one referenced numeric import stub
removes 19 decimal calls but increases stripped goto warnings from 34
to 35. Check the two-String body before assuming better names imply
better control flow. The iOS app and test binaries are never rebuilt.
