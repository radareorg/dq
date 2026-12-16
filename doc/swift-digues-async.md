# Digues Swift comparison 5 – async functions and their resume points

**Start with the continuation graph.** In 13 Swift declarations, the compiler
emitted 13 entries and 32 resume functions. The current Swift output has 45
standalone bodies per build. None of the headers says `async` or `throws`.
The original source has four throwing functions. The symbolized output
already knows every `.resumeN` name in a header, yet uses `closure.thunk`
for the addresses that connect the bodies.

I compared the two iOS builds against `test-digues/source` with r2dq
`4f08ac1` and radare2 `939134923a`. The latter includes the register fix
below. All paths to Swift files are relative to that source directory.
I tested the r2dq changes in temporary builds. The comparison scripts
are separate from the decompiler.

| Symptom across 45 bodies | With symbols | Stripped | Stripped after analyzing 33 import stubs |
| --- | ---: | ---: | ---: |
| `closure.thunk` references | 98 | 8 | 8 |
| Literal `return 0` | 14 | 23 | 23 |
| `swift_task_switch` calls printed | 22 | 22 | 22 |
| Unresolved goto warnings | 72 | 74 | 74 |
| Bare `CLZ` assignments | 2 | 2 | 2 |
| Decimal calls to import stubs | 0 | 81 | 0 |

Zero can be a genuine nil result. Check which path produces it. Also
count distinct instructions separately from printed calls. There are 20
instructions branching to `swift_task_switch` in the sample. Two joins
in the throwing cases below each print that transfer twice.

## 1. Find the resume edges before assigning source signatures

I tried a [release-specific ARM64 experiment](../test/scripts/digues-swift-resumes.ts).
It reads only the stripped code to predict addresses and kinds, then
scores them with `nm -n` on the symbolized twin. The code and read-only
constant sections are byte-identical across these builds.

| Evidence in stripped code | Predicted kind | References | Distinct target addresses in the symbol list |
| --- | --- | ---: | ---: |
| Address in `x0` before a terminal `swift_task_switch` or `x2` at selected async waits | `TY` suspend resume | 2,907 | 2,643 of 2,643 |
| Resume address stored beside the parent context | `TQ` await resume | 2,057 | 1,163 of 1,163 |

All **3,806 predicted targets** had the expected kind. I tuned the rules
on this release. As a smaller independent check I changed the code range
and runtime addresses for radare2's `mach0/SwiftAsynciOS` fixture and
recovered all nine distinct resume targets there. This measures address
and kind only. It cannot establish ownership, complete control flow or
source equivalence.

* My initial count of 4,812 counted demangled lines containing the words
  "resume partial". There are 5,084 raw `TQ`/`TY` symbol records.
  Aliases share code. One address has 527 Swift resume symbols. Keep the
  enclosing function and call site when following a shared continuation.
* The first pass found 3,785 distinct targets. Following a direct branch
  to a shared store and allowing a longer restore sequence recovered six.
  The last 15 needed copied or reloaded context registers and separate
  parent and resume stores. A naive adjacent `stp x22, xN` test also
  selected 12 unrelated targets, including closure forwarders.
* One code reference is still missed. At `0x10075e5a4` the target
  `0x100761398` goes into `x8`. A parent reloaded twice from `sp+56`
  is stored at +16 and the resume at +24, followed by
  `swift_continuation_init`. Another reference identifies this target.
  There were 4,965 adjacent `adrp/add` pairs pointing at known resumes
  in this image. The test identified 4,964 of them.
* Reuse the CFG, register definitions and import names in production.
  The script uses fixed section and stub offsets for the verified hashes.
  Check the context allocation or continuation initialization, the
  reaching store and the terminal transfer. Reject clobbers and conflicting
  paths. A frame marker alone is weak evidence. Of 4,975 occurrences of
  `orr x29, x29, 1 << 60`, only 3,568 were at known resume entries.

### Distinguish the three transfers

1. **Switch executor.** Follow the address passed to the runtime and
   preserve the executor arguments. The first hop may precede any
   source-level await. `AppCatalogue.decodeIcon` has no await in its body.
   `swift_asyncLet_get`, `swift_asyncLet_get_throwing`,
   `swift_asyncLet_finish` and `swift_task_future_wait_throwing` in this
   build take the resume address in `x2`. The first three have 108
   references in total. Keep a separate operation for joining child work.
2. **Await a child.** Follow the child entry and record the parent's
   resume address separately. At `0x1008ff390` the store
   `stp x22, x8, [x0]` links the parent to `0x1008ff3b4`. The branch at
   `0x1008ff3b0` starts `preparePhoto` at `0x100907284`. Merging the
   callee into the parent's basic blocks would confuse their frames.
3. **Finish.** There are 24 register branches in the symbolized sample.
   23 load the branch target from `[x22+8]`. Model the terminal transfer
   to the parent with the live result words, indirect storage or error.
   Preserve the other branch at `0x1007868ac` as a child invocation.
   Printing `(*x1)()` and then `return 0` loses a nonzero result and can
   also make a failure path appear to fall through.

### Follow the async descriptor through the call

The experiment checked 1,890 local `Tu` descriptors for 1,484 distinct
entries. Here it uses the symbolized descriptor locations and verifies
their values in the stripped image. Each signed 32-bit displacement is
relative to the descriptor itself. The following 32-bit word gives the
context size, 16 to 28,832 bytes in this corpus. Match the target address
and linkage name together. Local names can repeat.

For `MessageNotification.imageData`, the eight bytes at `0x101593640` are
`24 2b 1f ff 70 01 00 00`. The target is `0x100786164` and the allocation
is 368 bytes. A scan of aligned pairs in `__TEXT.__const` requiring only
a text pointer and a positive multiple of 16 up to 64 KiB also selected
1,193 unrelated pairs. Require a matching use of both words at the call.

## 2. Keep the two avatar paths separate

In `Shared/App/MessageNotification.swift:180–187,201–217`, both paths in
`avatarData` call `imageData` with the default size of 240. Only one path
should execute. At `0x100786794`, `pdq` tests `zf`, emits two unresolved
jumps and eventually prints `(*x3)()`. The code actually compares the
two words for "Single", falls back to a Swift string comparison, then
checks sender presence. Both paths use the descriptor above and share
the final branch at `0x1007868ac`.

| Path | Child saved in parent | Await resume | Executor resume | Returned Data? words |
| --- | --- | --- | --- | --- |
| Group with sender | +72 | `0x1007868b0` | `0x100786900` | +80, +88 |
| Single or missing sender | +96 | `0x100786a40` | `0x100786a90` | +104, +112 |

Follow the two incoming definitions of the context store through the
common branch. Each resume restores its own result pair. At
`0x100786924` the high nibble of the second word is compared with 14.
Only 15 takes the initials fallback. Keep this test specific to the
observed optional Data representation. A missing sender photo returns
sender initials with `sender.id ?? chat.id`, even when the group has a
photo. A missing sender uses the chat instead. Joining by callee alone
confuses these paths.

## 3. Separate the entry receiver, async error and synchronous error

`Shared/Settings/AppearanceSettings.swift:433–474` gives two controls for
`try await`. At the original `importPhoto` entry, `x20` is the store and
is saved at parent +64. At the child's await resume, `x20` is the
completion error. The child's successful tuple travels in `x0…x2`.
The caller stores the image at +120 and the JPEG pair at +128 and +136.

| Await resume | Error slot | Zero goes to | Nonzero goes to |
| --- | ---: | --- | --- |
| `importPhoto` at `0x1008ff3b4` | +144 | `0x1008ff43c` | `0x1008ff630` |
| `persistPhoto` at `0x1008ff830` | +320 | `0x1008ff8d0` | `0x1008ff894` |

Both resume functions choose an address before a common executor
switch. The lower address is the success path in one and the failure
path in the other. Test the branch predicate before naming the arms.
The synchronous `Task.checkCancellation()` at `0x1008ff46c` uses
`x21` for its error. Either failure must bypass UUID generation and
both dictionary mutations. Success returns a two-word filename ending
in `.jpg`. In `persistPhoto` a failed write retains the draft. A
successful write clears it, then cancellation discards the photo and
throws. A missing draft does no work.

I fixed the register attribution in radare2 commit `939134923a`.
For confirmed `TQ` and `TY` symbols, `afvrj` no longer assigns ordinary
method roles to the resume registers. This removed seven `self` and 18
`error` arguments across 20 resumes. All other register arguments and
the 13 original entries stayed identical. Ten symbolized listings
changed. The stripped output was byte-identical. The fix leaves the
error value available for recovery from the actual control flow.

### What still needs to change in r2dq

* [SwiftDemangler](../src/semantics/SwiftDemangler.ts) already identifies
  all 45 async symbols and the 32 resume wrappers. Carry `isAsync` and
  `throws` through the IR and [Swift generator](../src/codegen/SwiftCodeGenerator.ts)
  for a verified source entry. Give resume bodies their own machine
  inputs. Skipping source parameter completion for wrappers took
  `side: CGFloat` from five headers down to the one real input. Simply
  skipping the entire signature also regressed Void and String results
  to Int32. Keep the source result on the enclosing function.
* [Structurer](../src/analysis/Structurer.ts) fetches convention registers
  again after [IRBuilder](../src/analysis/IRBuilder.ts). Clearing the
  resume receiver only during IR construction left `if (self == 0)` in
  `persistPhoto`. Using the adjusted convention for both stages preserved
  the test on `x20`. [AstFixup](../src/structurer/AstFixup.ts) otherwise
  renames an unbound self register even when `afvrj` has no such argument.
* Disable inferred class-field matching on resume bodies until the
  receiver has a proven definition. In three bodies this removed four
  false `self._settings` references at offset 16. The stores are to
  `[x22+16]` at `0x1008f60e0` and `[x0+16]` at `0x1008ff984`.
  The latter initializes an array. The loads at `0x1008f6160` and
  `0x1008f6388` use collection storage. An earlier copy anywhere in
  the function is insufficient evidence in
  [ExprMapper.isSelfBase](../src/structurer/ExprMapper.ts).
* In `prepareWallpapers` at `0x1008f5ff0`, `needed` is computed before
  suspension. The set of current filenames is read again after the
  cancellation check. A file removed while awaiting `readPhotos` must
  stay absent. The two collection loops also reproduce the
  [bit scan issue](swift-digues-calls.md#6-recover-the-dictionary-loop-before-prettifying-the-poll-methods)
  at `0x1008f6394` and `0x100904a40`. At `0x100904a68` one cancellation
  getter call is printed twice.

## 4. Recover indirect results and callback arguments

In `Shared/Chat/LottieSticker.swift:77–85,96–106,214–218,461–479`,
`firstFrameImage` and `prepareForChat` both await `animation`. One entry
prints `return 0` and the other warns about an unresolved goto. The
instructions at `0x100810e8c` and `0x100811de8` branch to the same
`method.static.async` address, `0x1008114ac`. Neither branch has a local
successor. Both [call analysis](../src/analysis/CallSiteAnalyzer.ts)
and [instruction mapping](../src/structurer/InstructionMapper.ts) filter
branch targets by name.

A scratch change marked direct jumps to known async entries as tail
calls and used their Swift names. Exactly five bodies changed, recovering
two `animation` calls and one each to `readPhotos`, `preparePhoto` and
`writePhoto`. The prototype still treats these as returning the child's
value. Require a proven resume store and render the subsequent caller
work on the appropriate path.

* Before switching `x22` to the child, both sticker callers put parent
  +80 in `x0`. The child saves that pointer at +376, reloads it at
  `0x10081181c` and writes 72 bytes through it. The caller tests the
  second word for nil after resuming. Keep this hidden result buffer
  separate from the path in `x1,x2` and optional packed Data in `x3,x4`.
* The first caller clamps the truncated side to at least 1, uses 60 FPS
  and returns frame zero. The other uses a fixed side of 160 and 30 FPS,
  skips a cached poster and checks cancellation before remembering a
  decoded frame. A cancellation during decoding must suppress the write.
* Preferring exact `getNameAt` resume names over long formatted flags in
  [ExprMapper](../src/structurer/ExprMapper.ts) restored all 32 distinct
  names in address expressions and cut `closure.thunk` from 98 to 50.
  Six printed switches still repeat the address in the executor
  arguments. At `0x100810ecc`, for example, the executor pair is saved
  in `x2,x3` before `x0` becomes the code address. Preserve those values
  through the moves back to `x1,x2`.

### Two icon decoders make a positive and negative test

`Digues/Chat/Attachments/AppCatalogue.swift:159–168` builds an ImageIO
dictionary with a 216-pixel limit. Its async entry switches to
`0x100054550` and performs the work synchronously. An executor switch by
itself must never synthesize an awaited thumbnail call.

`Digues/Chat/Webxdc/WebxdcRunnerView.swift:242–244` creates an optional
UIImage and awaits a 240 by 240 thumbnail. At `0x10037c3e8` the initializer
result replaces the input word in `x20`. The listing stores the result
at frame +192 but still tests the old word. The nil path must skip the
request. The other path stores `0x10037c534` at frame +24 and passes
the context at +16 to both continuation runtime calls. The block address
is in `x2`, the width in `d0` and the copied height in `d1`. Both
dimensions are missing from the printed message send. At `0x10037c58c`
the final resume loads frame +144 and moves it into the result at
`0x10037c5a0`. The listing ends in `return 0`.

## Repeat the comparison

```sh
make
deno run --allow-read --allow-write --allow-run=r2,nm \
  test/scripts/compare-swift-digues.ts --async "$symbolized" "$stripped"
```

The [driver](../test/scripts/compare-swift-digues.ts) checks both hashes,
scores the stripped predictions, checks references within each sampled
group, and saves three sets of Swift listings. The labels come from the
symbolized build. Compare the listings to `agfj` and the instructions
at each address. These are static comparisons.

Separately, I ran 134 checks on six extracted Swift function bodies
with deterministic stand-ins for image decoding, file writes and related
app services. These included 72 avatar combinations, 26 checks on photo
state and cancellation, and 36 checks on sticker paths. They establish
expected source behavior. I did not run the iOS app or execute the
decompiler output.
