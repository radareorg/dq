# Swift decompilation roadmap

The goal is to recover Swift on ARM64 and arm64e, including optimized, stripped
iOS code. A reader should be able to follow every reachable path, tell where
each value came from and see which operations are still unresolved.

**Current priority is control flow and switches.** Start from the
[verified cases](#control-flow-and-switch-coverage). For the next change, give a
guarded payload two tests that call a function and write to shared storage. Make
the first test fail and the second succeed. Check the order and number of
effects before extending P1.1. Use P0.1 and P0.2 for missing values or edges and
U3 when the original table facts are incomplete. U1 remains the starting point
for async work.

## Work order

| Order                                                 | Owner    | Deliverable                                                                                       |
| ----------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------- |
| [U1–U6](#upstream-work-first)                         | Upstream | Supply missing instruction, control-flow and metadata facts in the sibling analysis repository.   |
| [I1–I4](#import-the-facts-here)                       | Here     | Read the [available facts](#evidence-already-available) once per image and preserve their origin. |
| [P0.1](#p01-preserve-values-and-failure-paths)        | Here     | Preserve effects and values across the control-flow graph (CFG).                                  |
| [P0.2](#p02-recover-regions-locally)                  | Here     | Recover regions around unsupported edges.                                                         |
| [P0.3](#p03-give-each-swift-value-one-layout)         | Here     | Track every piece of a value through calls and joins.                                             |
| [P1.1](#p11-recover-advanced-switches)                | Here     | Recover a switch from its selector through the last statement of every arm.                       |
| [P1.2](#p12-recover-objective-c-interoperation)       | Here     | Reconstruct message sends and forwarders.                                                         |
| [P1.3](#p13-bind-types-and-dispatch-at-the-call)      | Here     | Bind types, protocols and virtual calls.                                                          |
| [P1.4](#p14-reconstruct-errors-and-suspension)        | Here     | Reconstruct errors and async continuations.                                                       |
| [P2](#p2-recover-higher-level-swift)                  | Here     | Recover generics, closures, collections and source expressions.                                   |
| [P3](#p3-complete-less-common-layouts-and-constructs) | Here     | Complete complex layouts, coroutines and result builders.                                         |
| [Q1–Q5](#verification-and-completion)                 | Both     | [Check behavior](#running-checks), explain partial results and measure cost throughout.           |

Each checkbox describes work still open. Keep each change and its synthetic
regression together in a small commit in the owning repository. When closing an
item, record the test and any remaining limits.

## Evidence already available

The upstream interface described here includes changes through `a1634b9285`.
Keep symbol and class loading enabled. Read nominal types, methods, protocols
and fields from `icj`. Read the following optional keys under `ik info/`. Use
the recorded image virtual address for `<va>`, in lowercase hexadecimal with
`0x` and no leading zeros. Translate to the analysis load address once. A
missing key means unknown.

| Prefix                                  | Meaning and fields                                                                                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swift.async.<va>`                      | Code address with `role` equal to `entry`, `await_resume`, `suspend_resume` or `shared`. A checked direct call can add `descriptor`, `resume` and `tail` to the caller.                  |
| `swift.descriptor.<va>`                 | Data record with callee `entry` and `context_size` in bytes.                                                                                                                             |
| `swift.type.<va>`, `swift.generic.<va>` | Nominal descriptor with code `accessor`, counts `parameters`, `requirements`, `key_arguments`, `flags`, `parameter.<i>.flags` and `requirement.<i>.{record,flags,protocol}` where known. |
| `swift.protocol.<va>`                   | Protocol descriptor with `constraints`, `requirements` and `slot.<n>.{kind,flags}`.                                                                                                      |
| `swift.conformance.<va>`                | Conformance descriptor with `protocol`, `type`, `table` and verified local callable targets in `slot.<n>`.                                                                               |
| `swift.associated.<va>`                 | Associated type descriptor with `type`, `protocol`, `count` and `member.<i>.{name,type}`.                                                                                                |
| `swift.capture.<va>`                    | Capture descriptor with `count`, `sources`, `bindings`, `field.<i>.{typeref,type,storage}` and `source.<i>.{typeref,expression}`. Only some weak storage encodings are known.            |
| `swift.coroutine.<va>`                  | Method or override record with `kind` of `read` or `modify`, code `entry` and sometimes a verified `resume`.                                                                             |
| `swift.entry`, `swift.image`            | Main `record`, `vaddr`, `flags` and `kind`. Image info supplies `objc_imageinfo`, `flags`, `abi` and an optional `compiler_hint`.                                                        |

Indices `i` start at zero. Witness slots `n` start at one after the conformance
pointer. Base protocols and associated metadata consume slots. Generic
constraints are separate from callable requirements. A shared implementation can
have several valid names. Keep the complete set until a use disambiguates it.

### Existing behavior to preserve

- Conditional traps, residual branches with targets, labels and unknown effects
  survive into output. Multi-block switches, consecutive dispatches, common
  tails, some partial merges and distinct loop exits have coverage.
- Direct tuples and a tagged optional pair work for selected layouts. Keep
  `nil`, a zero pair and signed zero distinct. Preserve a single call when a
  result supplies several pieces.
- Small and immortal strings, byte comparisons, constant enum getters, some
  associated-type witnesses, closure names, imports, Objective-C categories and
  ordinary and authenticated selector stubs already have useful identities.
- Synchronous throwing wrappers support selected `try`, `try?`, typed catches,
  error switches and cleanup. Named async entries and resumes are separate. A
  nonthrowing single-block `Int` leaf can return through `[x22 + 8]`. General
  async reconstruction remains open.

## Upstream work first

Paths in this section are relative to the upstream repository. Keep raw records
and instruction effects available independently of Swift rendering.

- [ ] **U1. Report every proven async call site.** In
      `libr/bin/format/mach0/swift_async.inc.c`, the section lists
      `__swift_as_entry`, `__swift_as_ret` and `__swift_as_cont` already give
      stripped roles (`4263e4ddc7`). The direct `Tu` match (`bacbc8a994`) stops
      at the first successful match or a control transfer within 256 bytes. Keep
      that narrow result compatible. Add per-site records keyed by caller and
      tail address using bounded CFG analysis for split setup, spills, indirect
      descriptor loads and multiple exits. Require the descriptor size to feed
      `swift_task_alloc`, the child frame to contain the parent and listed
      resume, and the final transfer to agree with the entry. Test two edges to
      one resume, an unrelated aligned pair, a clobbered frame and a changed
      target. Only the two proven edges should survive.
- [ ] **U2. Complete authenticated control flow.** In
      `libr/arch/p/arm/plugin_cs.c` and `plugin_v35.c`, retain the 64-bit read,
      signed displacement and writeback of `ldraa` and `ldrab` (`6cf4824219`).
      Cover authenticated calls, jumps, return checks and failure effects in the
      instruction representation. Check both decoders where available, including
      an ordinary return and a failed authentication. The optional decoder still
      needs a verification run.
- [ ] **U3. Complete table evidence.** In `libr/anal/jmptbl.c` and ARM64
      analysis, build on guarded signed 64-bit deltas (`1f32ee8cf5`) and
      existing smaller widths. Cover alternate bases, scales, index biases,
      remaps and guards in predecessor blocks. Report the checked bound even
      when a read fails. Vary index width, clobber the checked register and
      truncate the last entry. Preserve distinct labels sharing a destination.
- [ ] **U4. Resolve remaining type references and layouts.** In
      `libr/bin/format/objc/mach0_swift.inc.c`, `libr/bin/format/swift/swift.c`
      and `libr/bin/mangling/swift-sd.c`, extend direct and indirect
      descriptors, fixed field offsets, generic headers and code accessors to
      authenticated symbolic references, Objective-C protocols, extended
      existentials, resilient layouts, opaque types and parameter packs. Check a
      fixed and a resilient type with identical fields. Remove offset evidence
      and preserve the unknown offset.
- [ ] **U5. Complete conformance and method records.** Local tables already have
      validated back pointers and callable slots (`2b527ea177`). Extend coverage
      to conditional, generic, retroactive and resilient records, external
      bindings and tables available only through fixups. Preserve base owners,
      override chains, relative slots and async or coroutine roles. Exercise
      constant, authenticated and writable data with fixups applied and
      unapplied. Reverse aliases, change the back pointer and truncate the slot
      span. Reject contradictory identities.
- [ ] **U6. Extend capture, coroutine and literal records.** Follow remaining
      capture source and weak storage forms. Expose read and modify resumptions
      beyond the adjacent yield-once pattern (`fc4cf35cd3`). Decode KeyPath
      component and argument records with checked lengths. Verify a nonadjacent
      resume, an ordinary getter, an indexed path and an unreadable argument.
      Preserve the existing length-checked UTF-16 constant strings
      (`b76ef7f5b1`).

**Upstream checks.** Build with `make -j4`. Start with the relevant cases in
`test/db/formats/mach0/swift_async`, `swift_metadata`, `swift_struct_layout`,
`test/db/anal/arm64-indirect`, `test/db/cmd/cmd_afcr` and `test/db/esil/arm_64`.
For a new field, assert both the raw value and its absence on bad input.

## Import the facts here

Start with `swiftWitnessIndex` in the [analysis client](../../src/r2/),
[convention and CFG types](../../src/r2/RadareInterface.ts) and
[metadata cache](../../src/r2/MetadataContext.ts). The client reads `icj`,
builds a local witness index and accepts `switch_op` and `switchop`. It still
needs a typed reader for the loader keys above.

- [ ] **I1. Index evidence once per image.** Start with async roles and
      descriptors. Store immutable records with their addresses, origin and
      conflicts. Preserve linker names alongside roles. Validate numeric range,
      section and record bounds before use. Test a nonzero load bias, missing
      keys, a shared role and reopening another image at the same address.
- [ ] **I2. Pass hidden register roles through the pipeline.** The Swift
      convention in `afcrj` exposes `rets`, `fprets`, `self`, `error` and the
      optional `sret` and `async` fields (`7d26cc5c58`). The last two still need
      explicit handling in `FunctionConvention`, the client and the IR. Check
      `afsj` and `aeafj` against actual register use. Test absent roles and a
      non-Swift neighbor. Keep per-function overrides out of shared caches.
- [ ] **I3. Merge metadata by identity.** Add the remaining key families
      incrementally. Reconcile local decoding with the loader by descriptor,
      owner, protocol and slot. Split combined field attributes such as
      `enum indirect` into tokens. Preserve repeated tuple types and labels.
      Test old input with no keys, agreeing sources and conflicting aliases.
- [ ] **I4. Carry instruction effects and switch evidence into IR.** Inspect
      `agfj` and `abj` before
      [normalization](../../src/analysis/CFGNormalizer.ts) and
      [lifting](../../src/analysis/IRBuilder.ts). Keep authentication, memory
      reads, writeback, failure edges and partial table bounds visible. Remove
      one fact at a time and verify the residual operation and target.

**First integration check.** With I1 and I2, recover the same entry, tail, child
entry and parent resume in named and stripped builds from the existing
single-site record. Keep a descriptor address classified as data. After U1, add
two outgoing sites and verify that neither overwrites the other. Defer
source-level `await` until the frame and return checks in P1.4 pass.

## Control flow and switch coverage

The following paths have synthetic regression coverage. The checkboxes below
describe the remaining work. Start with the
[CFG fixtures](../../test/fixtures/swift-cfg.ts) and
[execution driver](../../test/scripts/swift-regions.ts) to reproduce them. The
[roundtrip checks](../../test/scripts/check-roundtrip.ts) also build typed
examples, recover their bodies and execute the rebuilt Swift.

| Area             | Verified behavior                                                                                                                                                                                                                  | Local commits        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Values           | A long backward path can carry a value to a join. An intervening call can invalidate it. Switch selectors, pattern guards and loop headers keep their inputs live.                                                                 | `3449eeb`, `b89bdb4` |
| Regions          | Sequential diamonds and long switch tails use [immediate postdominators](../../src/analysis/Postdominators.ts). A cycle with two entries between two switches retains its explicit edges.                                          | `d517767`, `4af3db4` |
| Exits            | Aliased labels, direct fallthrough to the next arm, an early return, shared cleanup and a following switch preserve the order of writes and calls.                                                                                 | `5547597`            |
| Dense dispatch   | Guarded byte and halfword instruction offsets and signed 32-bit and 64-bit byte deltas are checked against the bytes. A separate register can hold the table page. Truncated or contradictory evidence keeps an indirect transfer. | `639d2c0`, `770b23c` |
| Index arithmetic | A checked immediate addition or subtraction can restore the original keys. A live index keeps its wrapping arithmetic. A mask stays in the selector and the guard supplies the bound.                                              | `81d7dc7`, `1c4b2b2` |
| Sparse dispatch  | Signed and unsigned comparisons can partition one 32-bit or 64-bit register. A second branch can reuse a comparison across a single incoming edge.                                                                                 | `f1e2232`, `4b8a0ed` |
| Enum names       | Proven metadata can name nested switches on distinct enum arguments and `switch self` in a nonmutating method. Shuffled raw values remain separate from tags.                                                                      | `a7a1202`            |
| Payloads         | Several ordered integer `where` tests can share a return. A counted substitution can describe three to eight recursive children of the same type. Three-child execution checks the order of the calls.                             | `7e3a957`, `46da7b1` |
| String keys      | Paired equality tests can select an optional enum result. Several keys can share one result and a verified miss can return `nil`.                                                                                                  | `3a0cb33`            |

## P0.1. Preserve values and failure paths

Start with [reaching definitions](../../src/passes/ReachingDefsPass.ts),
[IR construction](../../src/analysis/IRBuilder.ts) and
[trap tests](../../test/swift-traps-test.ts). The worklist spends at most 50
block visits per block on average. If it exhausts that budget, it invalidates
pending blocks and their descendants. Keep the
[long-path test](../../test/reaching-defs-test.ts) and
[header read tests](../../test/prologue-filter-test.ts) passing.

- [ ] Track flags, integer and floating-point registers, spills, memory versions
      and indirect targets per predecessor through joins and call clobbers. Test
      zero loop iterations, a conditional floating accumulator and a target
      overwritten on one edge. Keep an unresolved read on that edge.
- [ ] Separate checked and wrapping arithmetic, division, remainder, bounds,
      preconditions, forced unwraps and unidentified traps. Fold a guard only
      when the replacement fails in exactly the same circumstances. Reverse
      branch polarity and test overflow, signed minimum divided by −1, zero
      divisors, invalid indices, nil and an ordinary failure return.

## P0.2. Recover regions locally

Work through [function facts](../../src/analysis/FunctionFacts.ts),
[loop regions](../../src/structurer/LoopRegions.ts),
[switch synthesis](../../src/structurer/SwitchSynthesizer.ts) and the
[structurer](../../src/analysis/Structurer.ts).

- [ ] Generalize local recovery to non-switch diamonds and natural loops
      adjacent to a cycle with multiple entries. Whole-function recovery is
      bounded at 4096 blocks and 64 loops. Cross those limits with a small
      supported region on either side. Require a real back-edge and keep every
      external entry addressable.
- [ ] Extend the continuing-arm join to paths that exit after several blocks by
      throwing, trapping or making a tail call. Keep the default in the
      analysis. Pass different values through a partial merge into cleanup and a
      second switch. Check both the values and the order of observable calls.

**Done when** permuting block addresses leaves the results and ordered effects
unchanged in [switch regions](../../test/swift-switch-regions-test.ts) and
[loop regions](../../test/swift-loop-regions-test.ts). Removing a required edge
must leave a visible branch and a partial result.

## P0.3. Give each Swift value one layout

Use [ABI handling](../../src/semantics/SwiftABI.ts),
[direct layouts](../../src/semantics/SwiftDirect.ts),
[call recovery](../../src/semantics/SwiftDirectCalls.ts),
[indirect results](../../src/semantics/SwiftIndirectResult.ts) and
[value reconstruction](../../src/semantics/SwiftValues.ts).

| Storage                            | Rule to apply at each site                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `x0…x7` and floating-point inputs  | Advance the two argument banks independently. Respect width aliases and stack arguments.             |
| `x0…x3` and floating-point results | Read the convention's result lists. A register and its width aliases describe one piece.             |
| `x8`                               | Check that the pointer identifies the indirect result and reaches all required writes.               |
| `x20`                              | Bind a proven receiver at entry. Re-evaluate the value at every resume, where it may carry an error. |
| `x21`                              | Bind a synchronous error result separately for each verified throwing call.                          |
| `x22`                              | Track the current async frame, parent link and continuation.                                         |

- [ ] Share piece order, width, offset, bank and tag information across
      producers, calls, merges and returns before dead-code removal. Cover mixed
      tuples, narrow and packed fields, references and optional aggregates.
      Clobber one word on one path and require a partial value.
- [ ] Follow saved `x8` aliases across calls and joins. Require complete
      initialization on every successful exit. Test two aliases writing the same
      buffer, an error exit and one missing field on a success path.
- [ ] Keep both words of each `String` together across stores and calls.
      Preserve labels, overloads and unknown parameter types. Exercise two
      labeled initializers taking two strings and a float. An unknown layout
      must leave later bindings unresolved wherever their positions depend on
      it.
- [ ] Separate frame probes, dynamic sizing, scratch reuse, exclusivity and
      reference counting from observable work. Record every elision. Reuse a
      slot across a call and a visible write and compare both display modes.

## P1.1. Recover advanced switches

Work in this order. A valid low-level dispatch can survive even when its Swift
type or pattern remains unknown.

- [ ] **Prove the selector.** In
      [table decoding](../../src/passes/Arm64JumpTable.ts) and
      [switch recovery](../../src/passes/SwitchRecoveryPass.ts), follow
      two-stage index remaps, alternate scales and guards separated from the
      load by several blocks. Cross-check both tables, the default and every
      reaching definition. Extend the
      [decoder tests](../../test/switch-recovery-test.ts) with a clobber between
      checks, a truncated remap and duplicate targets. Count labels when
      verifying `amount`, including aliases.
- [ ] **Prove a sparse tree.** Extend
      [decision trees](../../src/analysis/SwiftDecisionTree.ts) to conditional
      selects, byte and halfword extensions and intervals too wide to enumerate.
      Short runs currently expand to at most 16 labels each and 128 total.
      Compare both ends of each interval. Overwrite the selector or flags
      between tests and keep independent predicates separate.
- [ ] **Own every arm.** Use P0.2 to structure inside out. Group identical
      destinations while retaining a real edge from one arm into another. Test
      nonadjacent targets, conditional fallthrough and an inner switch that
      continues an outer loop. Emit `fallthrough` only for a proven edge into
      the following case. Require proof of exhaustiveness before omitting a
      default. Keep an unresolved transfer if the default is missing and the
      domain is unknown.
- [ ] **Name plain cases.** Extend
      [enum switches](../../src/semantics/SwiftEnumSwitch.ts) to stripped types,
      mutating receivers and selectors split across registers or spills. Share
      proven mappings with constructors, equality and getters. Test shuffled raw
      values, two equal-width enums, a nonconstant arm and a real default. Keep
      ordinal tags distinct from raw values and descriptor order.
- [ ] **Bind payloads.** Extend
      [payload layouts](../../src/semantics/SwiftPayloadLayout.ts) and
      [patterns](../../src/semantics/SwiftPayloadSwitch.ts) beyond
      integer-shaped values. Cover labeled tuples, optionals, nested `if case`,
      `case let`, multiple discriminants and `where` with calls and stores.
      Scope each load to its proven case. On a failed guard try the next
      matching pattern without repeating any effect.
- [ ] **Decode indirect and mixed cases.** Extend
      [recursive cases](../../src/semantics/SwiftRecursiveSwitch.ts) and
      [empty tags](../../src/semantics/SwiftEmptyCases.ts) beyond small integer
      trees. Trace tag extraction, unmasking, box identity, inline leaves and
      projections back to the same input. Test multiple boxes, deep trees,
      heterogeneous tuples and shared empty tags. Preserve child order and
      evaluate each once. Remove a required secondary tag and demand an explicit
      unknown.
- [ ] **Recover string dispatch and failable initialization.** Follow paired
      equality, literal tables, `_findStringSwitchCase`, remapped indices and
      misses through
      [string switches](../../src/semantics/SwiftStringSwitch.ts). Extend
      stripped lookups, larger tables, effectful arms and mixed payload results.
      Require equality after a hash match. Exercise empty, Unicode, inline and
      long strings, reordered indices, a collision and a miss. Return `nil` from
      `init(rawValue:)` only on a proven failure path.

**Done when** the original and recovered traces agree for every selector
combination in the synthetic graphs. Check
[enum](../../test/swift-enum-switch-test.ts),
[payload](../../test/swift-payload-switch-test.ts),
[recursive](../../test/swift-recursive-test.ts) and
[string](../../test/swift-string-dispatch-test.ts) output after checking the
CFG.

## P1.2. Recover Objective-C interoperation

Upstream already resolves ordinary and authenticated `__objc_stubs` to
`objc_msgSend$<selector>` (`4a41498757`). Preserve unknown stubs when a selector
reference is missing. Use
[message decoding](../../src/semantics/ObjectiveCMessage.ts),
[Swift bridging](../../src/semantics/SwiftInterop.ts) and
[forwarders](../../src/semantics/SwiftObjCForwarder.ts).

- [ ] Combine selector, category, type encoding and receiver evidence for
      chained sends, superclass calls and initializers, indexed setters, stack
      arguments and aggregate returns. Test a typed subscript with mixed
      floating and integer arguments. A receiver conflict keeps the raw send.
- [ ] Pair `@objc` entries with Swift bodies through verified forwarding,
      indirect metadata accessors and object conversions. Check each argument,
      ownership transfer and chained return. Use equal arity with different
      encodings and a wrapper that performs an extra observable store.
- [ ] Use U2 and I4 to retain the loaded target and failure path through calls
      and returns. Elide only verified authentication bookkeeping. Compare an
      authenticated stub, a shared selector and an unresolved target.

## P1.3. Bind types and dispatch at the call

Use [protocol slots](../../src/r2/SwiftProtocolSlots.ts),
[witnesses](../../src/r2/SwiftWitnesses.ts),
[associated types](../../src/r2/SwiftAssociatedTypes.ts) and
[virtual calls](../../src/semantics/SwiftVTable.ts). Local readers already
handle subsets of resilient, conditional and retroactive records. Keep them
available when upstream evidence is absent.

- [ ] Use U4 and I3 to tie nominal descriptors, field layouts and accessors to
      concrete uses. Check stripped fields, indirect references and a
      conflicting type. Preserve resilient offsets until runtime evidence
      establishes them.
- [ ] Match protocol, concrete type, conformance, requirement kind, slot and
      receiver for calls inside a body. Resolve conditional requirements only
      with concrete substitutions. Change the receiver at one site and reverse
      alias order. Keep ambiguous dispatch indirect.
- [ ] Extend `ID`, `RawValue`, `Index` and `Element` substitutions to nested
      generics, optional and collection results and mutating witnesses. Test two
      protocols sharing one associated name and distinguish a pure copy from an
      iterator that updates state.
- [ ] Follow U5 vtable and superclass chains beyond scalar wrappers. Validate
      runtime bounds, relative offsets, owners, async entries and coroutine
      roles. Test two overrides, a shared implementation, changed bounds and an
      unverified receiver.

## P1.4. Reconstruct errors and suspension

[Error recovery](../../src/semantics/SwiftErrors.ts) currently handles selected
same-module free functions with up to eight integer inputs and `Int`, `Int?` or
`Void` results. [Async return recovery](../../src/semantics/SwiftAsync.ts)
handles a leaf. The [pipeline](../../src/engine/Decompiler.ts) needs a separate
representation for continuations that cross function boundaries.

- [ ] **Synchronous errors.** Extend per-call error definitions to methods,
      indirect calls, joins, arbitrary payloads, explicit error construction,
      `rethrows` and nested handlers. Check a side effect before a throw,
      success and failure cleanup, reversed enum order and unrelated `x21`
      writes. Keep unresolved error sites visible.
- [ ] **Continuation ownership.** After I1–I2, index edges by parent, site and
      frame identity. Record the child entry, saved resume, parent link, live
      values, restore and deallocation. Use separate incoming state for two
      callers sharing a resume. Keep a child call in its parent and the child's
      body separate. Bound traversal of cycles.
- [ ] **Transfer kinds.** Distinguish `swift_task_switch`, executor hops, child
      awaits, task joins, parent resumes and final parent returns. Check two
      hops without a child, two awaits, nested frames and a changed continuation
      slot. Emit `await` only for a proven suspension operation.
- [ ] **Resume state.** Rebind `x20` at each resume. Preserve live result
      pieces, `x8` buffers, spills and callback arguments. Reload mutable state
      after suspension. Check success, thrown error, cancellation and mutation
      while suspended. Count cleanup, setter and cancellation calls.
- [ ] **End-to-end check.** Extend [async tests](../../test/swift-async-test.ts)
      and [error tests](../../test/swift-errors-test.ts) with a native synthetic
      round trip combining two hops, child work, a shared resume and both exits.
      Compare ordered traces in named and stripped builds. Remove or contradict
      one edge and require a partial result at that site.

## P2. Recover higher-level Swift

### Generic values, closures and ownership

Build on P0.3 and P1.3. Start in [types](../../src/semantics/SwiftTypes.ts),
[callable values](../../src/semantics/SwiftCallable.ts),
[box layout](../../src/semantics/SwiftBoxLayout.ts) and
[runtime operations](../../src/semantics/SwiftRuntime.ts).

- [ ] Bind generic parameters, constraints, extension methods, hidden type
      metadata and witness arguments. Test two specializations and a missing
      witness. Keep hidden inputs out of the source signature and preserve the
      positions of later arguments.
- [ ] Recover existential containers, inline and boxed projections, opening,
      copying and destruction, including opened errors. Pass two conformers
      through one function and compare object lifetimes.
- [ ] Connect U6 capture descriptors to allocations, stores, weak boxes, partial
      applications and thick function/context pairs. Use the same code with two
      different captures and release a weakly captured object.
- [ ] Follow block invoke slots, captured context, queue, arguments and lifetime
      into a submitted callback. Test two queues and an ordinary function
      pointer with the same argument count.
- [ ] Classify value witnesses, outlined copy, take and destroy operations,
      array-buffer helpers and metadata accessors by behavior. Follow only
      verified thunks and preserve aliases of merged specializations. Strip
      names, add a visible store or call and require it to remain in the body.

### Values, collections and source expressions

Extend [collections](../../src/semantics/SwiftCollections.ts),
[collection flow](../../src/semantics/SwiftCollectionFlow.ts),
[layout](../../src/semantics/SwiftLayout.ts) and
[Swift emission](../../src/codegen/SwiftCodeGenerator.ts).

- [ ] Rebuild interpolation from ordered appends to one buffer, including
      formatting. Interleave two buffers, reuse storage and evaluate an
      effectful expression once.
- [ ] Recover proven bridges between `String` and `NSString`, arrays and date
      representations. Chain a formatter and a bridge. Preserve nil, failed
      conversion and ownership changes.
- [ ] Extend array literals, growth, append, count, checked subscripts, element
      stride and `for … in` beyond selected iterators and UTF-8 walks. Test
      empty, singleton, early exit and out-of-range access.
- [ ] Recover Dictionary and Set insertion, lookup, update, membership,
      collision probes and occupied-bucket iteration. Test duplicate keys, empty
      storage, sparse buckets and early termination.
- [ ] Recover `OptionSet` names from proven masks. Keep unknown bits and
      independent branches. Compare exact ordered output for all 256 masks of
      eight flags and a separate input containing an unnamed bit.
- [ ] Infer open and closed ranges, signed direction and `stride`. Compare
      empty, singleton, descending and nonunit-step sequences.
- [ ] Recover `if let`, `guard let`, nil comparisons, chaining, defaults and
      forced unwraps. Distinguish nil, a zero payload, early return and trap.
- [ ] Recover `as?` and `as!` with source and destination type evidence. Check
      success, optional input, failed optional cast and trapping cast.
- [ ] Recover memberwise and inlined initializers, stored properties, mutation
      and weak accesses. Test two fields of the same type, a weak reference, an
      unknown offset and a nearby unrelated allocation.
- [ ] Lift `Codable` keys and keyed encode/decode operations including
      `encodeIfPresent`. Compare an absent field, a present zero and a throwing
      encoder with cleanup.
- [ ] Recover named KeyPath components. Keep individual unknown components
      visible. Compare named, partly stripped and unrelated property loads.
- [ ] Bind `os_log` format records to argument types, order and encoded privacy
      qualifiers. Mix public and private arguments, an effectful expression and
      a malformed format.
- [ ] Generalize `defer` across normal, early, throwing and loop exits. Check
      that two nested cleanups run in reverse order exactly once on each
      applicable exit, including `continue`.

### Concurrency and property wrappers

- [ ] After P1.4, recover task creation, optional priority, child closures,
      `async let` joins, actor isolation and `MainActor` executor checks.
      Distinguish a plain closure, queue submission, task and executor hop.
- [ ] Link wrapper initialization, backing storage, `wrappedValue` and
      `projectedValue` through mutation. Compare an ordinary field with the same
      layout and require evidence of the wrapper accessor.

## P3. Complete less common layouts and constructs

- [ ] Consume `swift.entry` and `swift.image`. Distinguish `@main`, top-level
      code and an unknown entry. Preserve the origin of ABI and compiler hints.
      A hint alone cannot establish the Swift language mode.
- [ ] Recover `read` and `modify` yield-once bodies from U6, including the
      projected address, caller's uses, resumption and cleanup. Compare a
      mutable subscript, ordinary getter and async resume.
- [ ] Complete U4–U5 generic layouts, opaque results with packs, fixup-only
      witness bundles and difficult shared empty tags. Strip names and vary
      relocation application. Reject conflicting layouts or discriminators.
- [ ] Propagate UTF-16 constant strings and KeyPaths with arguments through I3.
      Test non-BMP text, truncation, an indexed path and an unreadable argument.
      Keep unknown components distinguishable from empty strings.
- [ ] Recover result builders from opaque result metadata, view constructors,
      modifiers, conditional branches and indirect stores. Test a conditional
      view and an unrelated aggregate of identical shape. A single state field
      or result buffer cannot establish a builder.

## Verification and completion

- [ ] **Q1. Report completeness per body.** Use stable reason codes and counts
      for unbound inputs, unwritten reads, missing result pieces, unknown
      effects, unresolved branches, errors, resumes and residual machine
      operations. Check each reason in text, `pdqj` and structural JSON. A body
      with unresolved required inputs must be marked partial.
- [ ] **Q2. Make decisions inspectable.** Attach source instructions and
      metadata to labels, inferred types, dispatch and every hidden operation.
      Trace one call and one elision through the assembly view, JSON,
      S-expressions and scripting interfaces. Verify every claimed input binding
      against its uses and keep residual targets accessible.
- [ ] **Q3. Measure scaling.** Separate image loading, analysis, reopening and
      per-function recovery. Track cold and warm runs, median and tail latency
      on generated images of increasing size. Count metadata reads and verify
      cache invalidation after relocation, setting, prototype and image changes.
- [ ] **Q4. Make saved analysis reproducible.** Version saved facts, settings
      and IR. Replay the same function and compare normalized output and
      diagnostics. Reject stale records after changing the image or settings.
- [ ] **Q5. Extend the synthetic matrix.** Use newly authored graphs, mock image
      records and small source fixtures only. Build fresh temporary outputs
      without overwriting existing test binaries. Vary optimized and unoptimized
      code, named and stripped metadata, relocation modes and malformed records.
      Resolve addresses separately for each build.

### Running checks

For manual inspection, set `pdqe.lang=swift` before `pdq`. Resolve the function
in each build and compare its CFG, signature and instructions before inspecting
the rendering. From this repository root, build and run the focused checks. The
three dedicated native targets require Darwin ARM64.

```sh
make
make -C test integration FILTER=swift
make -C test roundtrip ROUNDTRIP=swift
make -C test swift-metadata-runtime swift-objc-runtime swift-errors-runtime
```

Use `make test FILTER=swift` for the broader suite. The filter selects
integration specs only. Run `make test` for shared analysis or rendering
changes. See the [test targets](../../test/Makefile) and the existing
[metadata](../../test/scripts/check-swift-metadata.ts),
[interop](../../test/scripts/check-swift-objc.ts) and
[error](../../test/scripts/check-swift-errors.ts) checks.

For each completed feature, compare ordered calls, writes, results, errors,
traps and cleanup against the synthetic source or graph. Recompile and run
complete Swift output where supported. For the negative case, remove one
necessary fact and check the exact unresolved site, surviving effects and
partial status. A readable rendering alone cannot establish equivalence.
