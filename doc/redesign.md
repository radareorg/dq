# Decompiler redesign

[Work tracker](#9-work-tracker) · [Decision log](#10-decision-log)

**Progress — 36 of 39 main items complete (92%).** Count top-level items
in section 9 once each. The percentage measures completed decisions and
tests, not implementation time or instruction coverage.

**Next up** — PACKET-3, SIMT-2 and SIMT-3 need independent traces of TI
timing and SM110 lane behavior. The [follow-up work](#follow-up-work) is
tracked separately.

Architecture adapters describe machine behavior. ABI providers describe how
functions exchange values. Generic analysis reasons about values, effects and
control flow. Every new heuristic should identify the evidence that makes it
valid across targets.

Prefer typed operations, numeric slots and stable identities in analysis.
Decode names and textual metadata at the boundary that understands them.
Keep spellings for display, diagnostics and lookups when the input only
provides a name. Never infer identity from rendered text. Choose the
relation explicitly. Two register views can share storage yet differ in
width, and a partial overlap does not make them interchangeable.

Eliminate explicit `any` as each producer and its consumers move.
Use existing IR and AST types, narrow unknown external values at the
input boundary and type the corresponding test fixtures. Avoid moving
the cast into a helper, double assertions and broad index signatures.
Measure with `deno lint --no-config --rules-tags= --rules-include=no-explicit-any`
on the affected files. Record source and test counts separately.

When a change exposes a repeated check, a test double that needs a cast
or a fallback that parses printed output, trace why the code needs it.
Remove the cause in the same stage when the behavior is covered. Otherwise
record the failing case and the next check under the owning work item.

Keep the ESIL → IR → analysis → structuring → AST → rendering pipeline.
Move facts to the earliest stage that can establish them and remove the later
code that rediscovers them. Preserve the existing Swift, Kotlin, delayed
transfer and instruction lifting behavior as each replacement lands.

Start with the representation the callers already share. Add a pass, cache
or interface when a concrete case shows which fact is missing, which
implementations it replaces or which measured cost it removes. The diagrams
and example APIs below describe responsibilities. Several can live in one
function.

Sections 1–8 record the original review. Counts, line references and failing
examples describe the starting point. Use the tracker to see what still
applies.

## 1. Where the complexity is accumulating

The review counted **98,269 lines of TypeScript across 251 source files**.

| File | Lines | Main concern |
|---|---:|---|
| `Radare2Client.ts` | 4,532 | Metadata access mixed with semantic analysis |
| `InstructionMapper.ts` | 3,110 | Instruction decoding during AST generation |
| `PrologueEpilogueFilter.ts` | 3,052 | Has become a general optimization engine |
| `CallSiteAnalyzer.ts` | 2,991 | Multiple competing argument recovery strategies |
| `KotlinCodeGenerator.ts` | 2,882 | Semantic recovery inside the printer |
| `IRBuilder.ts` | 2,473 | Architecture and language dispatch |
| `TypePropagator.ts` | 2,015 | Multiple type representations |
| `AstFixup.ts` | 1,775 | Repairs information lost earlier |
| `Structurer.ts` | 1,742 | Orchestrates too many unrelated transformations |

The change history is equally revealing. Of the last 250 commits touching `src/`, 50 modified Structurer, 41 modified Decompiler and 37 modified Radare2Client.

Adding support for a new language or architecture should rarely require modifying those three files.

## 2. Architecture assumptions behind incorrect results

### Inferring ABI semantics from register names

The original `isCalleeSavedRegister()` in [ArchUtils.ts](../src/arch/ArchUtils.ts) used this logic.

```typescript
const arm32 = canonical.match(/^r(\d+)$/);
if (arm32) {
  const index = Number(arm32[1]);
  return index >= 4 && index <= 11;
}
if (["rbx", "r12", "r13", "r14", "r15"].includes(canonical)) {
  return true;
}
```

The ARM32 rule also matched x86-64 register names, making part of the subsequent x86 rule unreachable.

Reaching definitions disagreed with radare2’s calling convention database on the following registers.

| Convention | Incorrectly preserved | Incorrectly discarded |
|---|---|---|
| amd64 | r8–r11 | r12–r15 |
| Microsoft x64 | r8–r11 | rdi, rsi, r12–r15 |
| Swift ARM64 | x21 | — |

radare2 exposes these facts through `tcck`.

Passing its preservation lists into the existing `callStorage.preservedRegisters` mechanism corrected every mismatch in these probes.

[CallSiteAnalyzer.ts](../src/analysis/CallSiteAnalyzer.ts) also treated the presence of `preservedRegisters` as evidence that implicit argument forwarding required a prototype. [ABI-2](#abi-2--register-preservation) separates those decisions.

### Architecture state leaking between functions

[IRBuilder.ts](../src/analysis/IRBuilder.ts) applied each function’s calling convention to the same model. With two synthetic functions, the result depended on selection order.

| Decompilation order | Recovered arguments of function B |
|---|---|
| B alone | `arg1` |
| A followed by B | None |
| B followed by A | `arg1` |

A had a custom calling convention. B had no explicit convention.

[ABI-1](#abi-1--isolate-function-roles-during-lifting) isolated these roles.
[ABI-3](#abi-3a--physical-register-identity-and-function-roles) shares the physical profile and resolves roles separately for each function and call.

### Other architecture leaks

| Location | Current assumption | Generalized construction |
|---|---|---|
| [CheckedCallResult.ts](../src/semantics/CheckedCallResult.ts) | Direct test of a result passed in the same slot | RECOVER-1a and RECOVER-1b verify the tested register view, flag producer and transfer to the first argument |
| [CallSiteAnalyzer.ts](../src/analysis/CallSiteAnalyzer.ts) | Counted and CoreFoundation varargs checked `x0` | ABI-7a shares stack argument recovery. ABI-7b covers counted reductions |
| [VoidReturn.ts](../src/semantics/VoidReturn.ts) | A guarded cleanup required `cbz x0` and a 64-bit load | RECOVER-1c shares the zero test and checks result slots, pointer width, the cleanup argument and the rejoin |
| [AllocationWrapper.ts](../src/analysis/AllocationWrapper.ts) | Exact ARM64 instruction strings and byte lengths | RECOVER-2 verifies the target, argument transfer, restored frame and result storage |
| [CRecompilePass.ts](../src/analysis/CRecompilePass.ts) | `push`, `pop`, `rsp`, 8 bytes | RECOVER-3 verifies the stack adjustments, slot and transfer from lifted effects |
| [TypePropagator.ts](../src/analysis/TypePropagator.ts) | Local ARM/x86 alias tables | [ABI-5](#abi-5--type-facts-and-result-storage) uses the resolved profile |
| [PrologueEpilogueFilter.ts](../src/structurer/PrologueEpilogueFilter.ts) | Default return register was `x0` | [ABI-6](#abi-6--require-evidence-for-scalar-result-storage) uses explicit result storage or ABI roles even without a profile |
| [StackArguments.ts](../src/analysis/StackArguments.ts) | Four-byte words, maximum six arguments | [ABI-4](#abi-4--stack-argument-vectors) now uses the ABI layout |

## 3. Target architecture

```text
                    radare2
                       │
          ┌────────────┴────────────┐
          │                         │
    Architecture adapter       ABI provider
    instruction semantics      calling conventions
    register effects           arguments / results
    predicates                 preserved registers
    delay slots                stack layout
          │                         │
          └────────────┬────────────┘
                       ▼
                Normalized IR
                       │
              CFG + dataflow
                       │
               Semantic recovery
                       │
              Region structuring
                       │
                      AST
                       │
              Language renderers
```

The [value representation RFC](astrfc.md#migration) compares the current
fixed-point pass, demand-driven block summaries and pruned register SSA.
The [first comparison](value-trial.md) found the same tuple recovery with
local scans, indexed writes and demanded block arguments. Indexing paid
off for repeated distant reads. The [production follow-up](value-trial.md#production-follow-up)
keeps the existing pass and reuses long scans in call and instruction
recovery. FACTS-1 uses the existing CFG independently of this choice.

Four independent concepts should exist.

| Component | Responsibility |
|---|---|
| Architecture | How the processor executes instructions |
| ABI | How functions exchange values |
| Language semantics | How source-language constructs are lowered |
| Renderer | How recovered constructs are expressed |

ARM64 running Swift, ARM64 running C, and ARM64 running Go share instruction semantics but can have radically different calling conventions.

Similarly, C compiled for ARM64, RISC-V and x86 should benefit from the same semantic recovery algorithms.

### Existing example

In [DelayedControlFlow.ts](../src/analysis/DelayedControlFlow.ts#L30), MIPS and SPARC adapters provide a `DelayedTransferFact`. Generic code handles execution order, predicates, slot ownership and preservation of effects. Use the same division of responsibilities for other machine effects.

### VLIW packets and SIMT execution

Packet membership determines which operations execute together. A thread
predicate determines who participates. Keep these questions separate from
each other, SIMD element widths, delayed transfers and result latency.

- **VLIW** — One decoder row owns the address, bytes and CFG edges. Identify
  a slot by parent address and array index. Its bit ranges can be shared or
  discontiguous. Execute only the parent's complete ESIL. It samples inputs,
  addresses and predicates before conflicting writes and encodes any proven
  forwarding. Slot order is for display. Keep cycle ranges as metadata.
  KVX, Xtensa FLIX and Hexagon currently provide partial ESIL. TI C6x/C64x
  provides decoded packets. Decide support per packet from the parent
  evidence. Keep proven CFG edges and an unknown effect for `modeled: false`.
- **SIMT** — Render a thread's control flow using the execution and target
  predicates supplied by the adapter. An inactive thread retains its old
  values and performs no access. Keep uniform operands, memory spaces and
  scheduling fields on the instruction. A CFG join alone proves neither
  reconvergence nor synchronization.
- Keep the existing IR for ordered effects, predicates and unknown effects.
  Introduce additional representations when a specific unsupported operation
  and a consumer require them. Never infer parallelism from display syntax.

## 4. Generalize constructions at the IR level

Consider these instruction sequences.

```asm
; ARM64
bl   producer
cbz  x0, failure
bl   consumer
```

```asm
; x86-64
call producer
test rax, rax
je   failure
mov  rdi, rax
call consumer
```

```asm
; RISC-V
call producer
beqz a0, failure
call consumer
```

Given compatible prototypes and verified dataflow, all three can represent the same operation.

```c
p = producer();
if (!p)
    goto failure;
consumer(p);
```

RECOVER-1 uses the existing IR to establish the following facts for all
three sequences. The first argument can stay in place or move once.

```text
v1 = call producer()
branch eq(v1, 0), failure, success

success:
    call consumer(v1)
```

The recovery algorithm then asks the following questions.

- Does the condition test the result of a call?
- Which successor establishes that result as nonzero?
- Does the same value reach the next call?
- Is its width compatible with the receiving argument?
- Are there intervening effects that invalidate the transformation?

One implementation can then support any architecture capable of producing those facts.

Replace architecture checks with semantic preconditions that establish why the transformation is valid.

## 5. The biggest opportunity to delete code is value recovery

Use [RegisterInputs](../src/analysis/RegisterInputs.ts) for the nearest
write to a single register. A write, a blocked path and an unchanged
entry value are distinct results. Select-aware clients can inspect the
instruction. Other clients stop on a conditional definition. Request
fallthrough or preserved-call traversal only with evidence for it.

Use reaching definitions for values crossing block boundaries. Keep
queries that collect a whole argument list, recover a call result or
prove safe statement removal separate. They consume multiple definitions
and need evidence about intervening uses. Share storage and effect checks
instead of adding a general value service. A migration should delete the
old scan and exercise its previous acceptance and rejection cases.
Require a net reduction in production lines across the completed migration,
including adapters, fallbacks and cache management. Report tests and
benchmarks separately. Preserve correctness even when it costs lines.

For repeated local reads, bind one `registerWriteIndex` to an immutable
instruction list, architecture and traversal policy. Discard it on a new
analysis or mapping context. Each register spelling retains at most one
long interval. The next lookup checks intervening instructions before
reusing a result. Single reads can keep using `registerDefinitionBefore`.
For values already in a register map, use `ArchModel.registerValue` to
probe matching storage views. Conflicting script aliases retain their
original map order.

### Global variable declarations

Read `avgj` once per analysis metadata snapshot. A rename or retype must
refresh the declaration even when the loader symbols stay cached. Resolve
the address first, including any proven global pointer base. At an exact
match prefer the declared name over a flag or loader symbol. Keep address
materialization (`&counter`) distinct from a load or store (`counter`).

Carry the declaration through value recovery as storage metadata. Keep
the memory operation and its machine width. Apply the target C type only
when the access, object size in bytes and parsed type width agree. Partial
accesses retain their own width, and interior addresses need separate
offset or field evidence. Index `tlj` links alongside `avgj` ranges and prefer
an explicit declaration at the same base. Resolve a field only at its
known offset and width, or an array element at an aligned index within
the declared bound. A declaration gives no evidence about the
contents or immutability of storage.

Keep the load and store cases in `test/expr-mapper-global-address-test.ts`
when moving this lookup earlier in the pipeline. In particular, folding
`*(&total)` to `total` loses a narrow access if the declaration is wider
than the instruction.

### Analysis metadata and writeback

Use the same field layouts for `tsj` and `tuj`. Union alternatives overlap
at offset zero. Select a member only if exactly one member matches the
access width. Keep an ambiguous access explicit through AST cleanup.

Keep the `afvxj` read and write sets separate on the instruction. Use
`axvj` when the first command is unavailable. A name must exist in
`afvj` and agree with storage. An argument reference alone cannot prove
that a register still holds an entry value. When replacing the current
value recovery passes, preserve the original site for each memory effect.

Match an `ahj` enum hint against the selected numeric operand, its machine
width and one member of the named enum. Preserve the integer for analysis.
Keep return and frame hints visible as annotations. They cannot prove an
unconditional result or the stack delta along a particular path.

[Analysis export](analysis-export.md) runs after rendering. Use one command
builder for replay (`pdq*`), pending changes with conflict comments (`pdq**`)
and opt-in live writes. Gather evidence before emitting definitions, ABI
metadata, variables and references in dependency order. Share record
declarations with C output, including padding and arrays of records.

Use entry register liveness for both tagged argument types and register
reads. Derive stack references at the original instruction. A propagated
expression can appear at a different address. Require an exact function
target for an indirect call and consistent access widths for a new global.
Exercise the full cycle in `test/scripts/check-analysis-export.ts`. Check
that a second decompilation uses the new facts and leaves no pending writes.

### Values from outside the binary

[FACTS-1](#p2--dataflow-and-representation) uses the current instruction
order and CFG. The [fact document](facts.md) records storage, scope, strength,
values and source independently of the [representation experiment](astrfc.md#facts-from-outside-the-binary).

- The radare2 client reads configured registers and an optional capture
  once per invocation. It validates records against the register profile
  and open image. Runtime pointers retain their original bits and must map
  into the image after rebasing.
- [Entry availability](../src/analysis/EntryRegisters.ts) intersects the
  surviving register views at joins before substituting any reads. A MIPS
  PIC prologue that writes `gp` from `t9` ends the `anal.gp` assumption.
  [External facts](../src/analysis/ExternalFacts.ts) reject conflicting
  entry values and retain the source of each assumption used.
- Register, ABI slot and memory observations annotate matching program
  points. Observed targets remain separate from executable call targets
  and switch edges. The renderer uses the shared function notes. No
  representation trial needs to change the importer or the output contract.

## 6. The IR needs stronger guarantees

### Never use `toString()` for semantic equality

The original [reaching definitions pass](../src/passes/ReachingDefsPass.ts)
compared expressions using their printed representation.

```typescript
return left.toString() === right.toString();
```

Two incorrect merges were reproduced.

- An 8-bit load and a 64-bit load from the same address were considered identical.
- A register containing its original function-entry value and a register read after a clobbering call were considered identical.

Reversing predecessor order changed which value survived.

[IR-1](#ir-1--structural-value-equality) introduced structural comparison
for these joins. FLOW-1 records when versions would add precision.

### Unify memory identity

The initial review found several competing spellings of memory identity.

```text
base:offset
role:base:offset
base:registerWidth:offset:width
```

The indexed stack store in this example must remain visible.

```c
*(esp + ecx * 4) = 42;
foo();
```

The original output incorrectly passed the stored value as an argument.

```c
foo(42);
```

The indexed store was interpreted as a fixed outgoing argument slot and subsequently removed.

[Storage](../src/ir/Storage.ts) reuses the IR register or memory reference.
Keep the address terms and access width on that operand. Use `sameStorage`
for exact identity, `storageOverlaps` for known overlap and `mayAlias` when
an uncertain write could invalidate a value. A printed variable name
cannot answer any of these questions.

## 7. Make Structurer considerably smaller

Structurer should primarily answer one question.

**How can this control-flow graph be represented as structured source code?**

At the start of the review it also performed Swift method resolution,
calling convention initialization, argument recovery, register propagation,
dead code elimination, type inference, declaration merging and runtime
cleanup. It now orders those stages and builds regions. Keep register
naming and declaration cleanup in AstFixup after the final region changes.

Give each transformation an explicit stage.

```text
Machine IR
    ↓
Value and effect analysis
    ↓
Call recovery
    ↓
Condition recovery
    ↓
Control-flow regions
    ↓
AST construction
    ↓
AST simplification
    ↓
Type propagation
    ↓
Language presentation
```

The review identified overlapping liveness and dead-store algorithms in three files.

- `PrologueEpilogueFilter.ts`
- `AstFixup.ts`
- `DeadCodeElimPass.ts`

The first two contained 4,827 lines at review time and 4,236 at 8178ef8.

Some simplification necessarily belongs at different representation levels, but the rules for reads, writes, aliases and observable effects should be shared.

## 8. Other smells worth addressing

- **Duplicated analysis.** LANG-1 removed the second CIL stack recovery run. Keep both engine and direct structuring paths covered when changing recovery order.
- **Untyped metadata.** The initial audit counted 605 uses of `as any` in `src/`. Track all explicit uses of `any` with Deno from `e7de38e` onward. Reuse typed instruction fields before adding another metadata container.
- **AST copies.** [cloneAst](../src/ast/HighLevelAST.ts) preserves references within a copy. See AST-1 for shared facts.
- **Language dispatch.** [Swift recovery](../src/semantics/SwiftRecovery.ts) now owns preparation and recovery order. Keep target rules in those stages.
- **Configuration.** [analysisOptions](../src/utils/Config.ts) captures immutable options for each invocation. Reuse those options in hooks and nested analysis.
- **Structured output.** Traversal and serialization share child fields. Serialization explicitly selects extra public metadata.

## 9. Work tracker

Use one commit per stage. Include its regression tests and update this file
in that commit. Check an item when its behavior is verified. Record the
decision, evidence and any remaining limits in section 10. Run `make` and
`make test` before closing a series and investigate any change from baseline.
Keep existing assertions and golden files intact unless a separately reviewed
behavior change justifies an update.

Revise the open items as evidence changes. When an existing fact solves the
problem, drop the proposed machinery. When a failing example survives a
change, locate the first stage that loses information and track it there.
Report production line changes separately from tests and documentation.

Treat a regression as evidence about the design. Reproduce the last good
and first bad stage. Record which assumption failed, which other consumers
share it and which layer owns the fix. For effect-sensitive queries, test
the same behavior with minimal metadata and with the real lifted effects,
then change one fact that must prevent recovery. Keep the end-to-end
fixture. Prefer correcting an existing proof to adding a backend exception.
If the design still needs a workaround, leave a tracked item with the
evidence required to retire it.

### P0 · Correctness

- [x] **ABI-1** Isolate each function's argument, result and receiver roles
  during IR construction. Compare single and batch lifting in both orders
  with renamed registers and an empty dynamic convention (§2).
- [x] **ABI-2** Use radare2 preservation facts for default and named calls.
  Separate preservation from implicit argument forwarding. Verify AMD64,
  Microsoft x64, Swift ARM64, aliases and missing metadata. Retain the
  behavior of windowed calls and interrupts (§2).
- [x] **IR-1** Replace printed equality in reaching definitions with structural
  equality. Distinguish load widths and entry values from post-call reads.
  Reverse CFG predecessor and block insertion order in both regressions (§6).
- [x] **IR-2** Reject indexed addresses as fixed outgoing arguments. Keep the
  store in the `esp + ecx * 4` example and test a real fixed slot alongside it (§6).

### P1 · Architecture boundaries and shared analysis

- [x] **ABI-3** Separate the immutable register profile from function and call
  conventions. Share the same facts across lifting, passes and structuring.
  Cover multiword results, receivers, error registers and call overrides (§3).
  - [x] **ABI-3a** Index physical registers once and derive independent role
    assignments. Resolve argument indexes through alias identity.
  - [x] **ABI-3b** Carry the resolved roles through the pipeline. Retain
    instruction-specific storage and isolate callee overrides.
- [x] **ABI-4** Derive stack argument offsets, stride and slot count from the
  ABI. Remove the four-byte and six-argument assumptions in `StackArguments` (§2).
- [x] **ABI-5** Use profile aliases in `TypePropagator` and explicit or unknown
  result storage in `PrologueEpilogueFilter` (§2).
- [x] **STORAGE-1** Unify IR storage identity including space, base, index, scale,
  offset and width. Provide distinct exact, overlap and may-alias queries (§6).
  - [x] **STORAGE-1a** Define storage relations over IR operands and apply
    them to stack load forwarding.
  - [x] **STORAGE-1b** Key reaching definitions by location. Preserve editable
    snapshots and require matching store widths across paths.
  - [x] **STORAGE-1c** Use typed slots for outgoing arguments. Keep partial
    and uncertain stores visible with and without snapshots.
- [x] **NATIVE-1** Restore CFabric parity for the storage passes and add
  the storage relation tests to the native parity suite (§6).
- [x] **NATIVE-2** Use the same byte-order and signedness rules in both
  table readers. Keep instruction scaling in the architecture adapter.
  Run the entire native parity suite with the CI compiler (§§3, 6).
- [x] **PACKET-1** Keep the execution packet intact through CFG recovery
  and lifting. Require complete encoding and ESIL. Preserve incoming reads
  and a barrier on failed lifts (§3).
- [x] **PACKET-2** Check packet transfers through optimization and rendering.
  Exercise distinct successors, a copy on both edges, a call and a return.
  Verify the reaching definitions at the transfer include its preparation.
  - [x] **PACKET-2a** Distinguish reported purity from verified call
    effects. A packet can write memory even if its parent is a branch.
  - [x] **PACKET-2b** Audit loop and ternary recovery for a store and
    branch at the same address. Preserve the old address, old predicate
    and exactly one store.
  - [x] **PACKET-2c** Check counted loops and combined exits when an
    iterator or a second exit test shares its address with a store.
    Require evidence that every consumed effect is represented.
  - [x] **PACKET-2d** Keep a packet's trailing word from executing twice
    in a block. Distinguish an explicit alternative entry from a sequential
    decode of the same bytes.
- [ ] **PACKET-3** Verify cycle-dependent results and delayed transfers
  against TI traces before enabling their execution. Preserve opaque packets.
  - [ ] **PACKET-3a** Compare a read before and after the first cycle
    when a result becomes visible. Record issue cycles, register values
    and predicate state. Include a multi-cycle NOP.
  - [ ] **PACKET-3b** Check both outcomes of a delayed branch. Compare
    the intervening writes and next PC with the trace. Count cycles
    independently of the number of decoded instructions.
- [x] **SIMT-1** Recover direct per-thread branches. Test positive, inverted
  and combined predicates and missing facts. Preserve unknown effects.
- [ ] **SIMT-2** Prove guarded writes and memory accesses with partial
  participation. With active mask 0111 and predicate 0101, writes affect
  lanes 0 and 2, or only lane 1 under inversion. Lane 3 stays inactive.
  Cover exited threads, address spaces and cross-thread operations before
  modeling barriers, votes or shuffles.
  - [x] **SIMT-2a** Lift a full-width SM110 immediate move. Test both
    polarities, disabled writes, discarded results and conflicting roles.
  - [x] **SIMT-2b** Keep the guard on opaque loads and stores. Preserve
    the address space and uniform input without inventing a pointer.
  - [ ] **SIMT-2c** Verify width, address calculation and fault behavior
    against a trace before emitting concrete memory accesses. Record
    the descriptor, address space, effective addresses, width and active
    lanes. Include an invalid address on an inactive lane.
  - [x] **SIMT-2d** Recover a predicate producer. Check its source widths,
    comparison and any combined predicate before substituting it into
    a branch or data operation. Check a predicate overwritten after use.
  - [x] **SIMT-2e** Check the type of a folded predicate when a low address also resolves as text.
- [ ] **SIMT-3** Verify guarded direct and register calls, exits and
  synchronization separately. Preserve the active path when a call is skipped.
  - [x] **SIMT-3a** Keep direct and indirect calls inside the decoded execution and target predicates.
  - [x] **SIMT-3b** Keep the exit guard and the skipped path in the CFG, leaving lane termination opaque.
  - [x] **SIMT-3c** Test opposite call guards in the same block and prevent result forwarding across guards.
  - [ ] **SIMT-3d** Compare call, return and exit masks with the active
    lanes at the next instruction. Check the skipped path and ensure a
    terminated lane cannot participate later.
  - [ ] **SIMT-3e** Compare barrier arrival and release masks under
    partial participation. Keep votes and shuffles opaque until the
    operation and its participating lanes are independently verified.
- [x] **LIFT-1** Normalize predicates, calls, register writes and memory effects
  in adapters. Follow the delayed-transfer model. Move instruction decoding
  out of `InstructionMapper` and reduce target dispatch in `IRBuilder` (§§1, 3).
  - [x] **LIFT-1a** Replace `InstructionMapper.zeroedRegister` with a typed
    register write. Cover two- and three-operand forms, partial writes and
    distinct source reads. Preserve other effects of the same instruction.
  - [x] **LIFT-1b** Check which conditional moves already carry a predicate
    and both values in IR. Move only missing decoding into adapters before
    deleting the corresponding mnemonic checks in `InstructionMapper`.
    Cover immediate and memory inputs before removing its `operandText`
    fallback. A displayed operand alone cannot establish register identity.
    Start with [structured operands](../test/disassembly-parser-structured-test.ts)
    for `csel` and the missing operation type for `csinc`. Check lifted
    arms against [the ternary tests](../test/ternary-synthesizer-test.ts).
    Preserve extra stores, other register writes and repeated writes to
    the destination. Remove the fixture casts as each case moves.
    - [x] **LIFT-1b.1** Use the same rule for consuming a whole select
      in all three paths. Check the statements that survive a rejected fold.
    - [x] **LIFT-1b.2** Read lifted values and source predicates first.
      Keep suffixes, trailing condition codes and implicit false operands
      in the instruction adapter. Reuse the IR value check when inspecting
      intervening writes to flags.
    - [x] **LIFT-1b.3** Remove the independent default register profile
      in initializer recovery. Share parameter mapping with argument
      recovery and test a register alias supplied only by the profile.
  - [x] **LIFT-1e** Use decoded comparisons and address operands through mapping, including an unknown display mnemonic.
  - [x] **LIFT-1f** Distinguish page immediates from memory operands before probing for strings.
  - [x] **LIFT-1c** Retire the second copy of each call fact on the
    instruction. Check direct, copied and shared results, including a
    producer already handled by a source statement on a later pass.
    Remove duplicate stub resolution and type the remaining call inputs.
  - [x] **LIFT-1d** Follow one typed signature through argument recovery.
    - [x] **LIFT-1d.1** Type the producer and its cache. Check address-only
      and forwarded targets, malformed arguments and both return spellings.
    - [x] **LIFT-1d.2** Share parameter types and arity across register,
      stack and snapshot recovery, including a failed lookup. Preserve
      the address on a display-name fallback. Check variadic tails.
- [x] **STORAGE-2** Retire remaining text keys for memory (§6).
  - [x] **STORAGE-2f** Compare the late `getFunctionVars` query in `Structurer` with
    `IRFunction.localVarFacts` for frame-object addresses. Check functions
    with no stack facts before dropping the second lookup.
  - [x] **STORAGE-2a** Match initializers to loop updates by storage.
    Preserve signed offsets, indexes and access sizes. Remove the text
    keys and the duplicate initializer and iterator locations.
  - [x] **STORAGE-2b** Stop initializer lookup at intervening writes that
    may change the counter. Keep earlier assignments across disjoint writes.
  - [x] **STORAGE-2c** Replace the five-instruction CIL mnemonic search
    with the actual value consumed by the local store. Keep decoding in
    `CilStackRecovery`.
  - [x] **STORAGE-2d** Validate the reaching address definition before
    following an indirect update. Keep target syntax out of loop recovery.
  - [x] **STORAGE-2e** Use the same typed operation and amount for loop
    steps and fixed offsets. Preserve the full source of cross-register
    updates and test zero, wide constants and reversed operands.
  - [x] **STORAGE-2h** Replace `TypePropagator.memoryKey`'s printed AST with stable address
    facts. Obtain frame roles from the register profile.
  - [x] **STORAGE-2g** Separate local names from access widths in `StackSlotNameMap`.
    A narrow access can name part of a larger local.
- [x] **VALUE-1** Start with a duplicated scan from VALUE-2. Reuse reaching
  definitions, storage relations and the CFG directly. Extract only the
  queries needed to retire competing scans. The query list in §5 is a set
  of candidates.
  - [x] **VALUE-1a** Fold integer operands in IR for both snapshots and
    local definitions. Remove the AST evaluator that rebuilds every
    operation with 64-bit operands. Keep floating-point operations separate.
  - [x] **VALUE-1b** Pass the same binary operation facts through
    `StackArguments`. Check wrapping arithmetic, copies, floating-point
    inputs and a wider destination slot.
- [x] **VALUE-2** Migrate and delete private backward scans in
  `CallSiteAnalyzer`, `InstructionMapper`, `CallArgRecovery`, `ExprMapper`
  and `Structurer`. Track each migration separately in the log (§5).
  - [x] **VALUE-2h** Check independent guarded updates, overlapping arms and hidden transfers.
  - [x] **VALUE-2i** Keep proven literal transfers through a later store without reviving killed snapshots.
  - [x] **VALUE-2g** Distinguish an unavailable conditional value from an absent definition.
  - [x] **VALUE-2f** Separate entry from blocked dispatch and invalidate overwritten pointer spills.
  - [x] **VALUE-2e** Check equivalent branch forms, conflicting edges and incomplete lifts.
  - [x] **VALUE-2d** Distinguish a guarded program counter write from a conditional data write.
  - [x] **VALUE-2c** Resolve SwiftUI state bytes at the store, before later register writes.
  - [x] **VALUE-2b** Share the nearest register definition for calls,
    JNI, stored arguments and expression constants.
  - [x] **VALUE-2a** Replace the separate `push`/`pop` literal lookup in
    `InstructionMapper`. The [syscall fixtures](../test/syscall-lifting-test.ts)
    also supply abbreviated effects without pointer updates. Distinguish
    sampling a value from proving that all stack effects can be removed.
    Test conflicting operands, offsets and reload destinations.
- [x] **RECOVER-1** Generalize `CheckedCallResult` and the pointer forwarding
  path in `CallSiteAnalyzer`. Compare normalized facts for ARM64, x86-64 and
  RISC-V. Test incompatible widths, wrong edges and intervening writes (§4).
  - [x] **RECOVER-1a** Decode direct register zero tests in the instruction
    adapter. Verify result and argument storage in both recovery paths.
  - [x] **RECOVER-1b** Cover a separate flag producer and the copy from
    result to argument storage in the x86-64 example. Reject unrelated
    flag writes and partial copies.
    - [x] **RECOVER-1b.1** Share the comparison behind a branch. Check
      masks, width, flag clobbers and the structured fallthrough.
    - [x] **RECOVER-1b.2** Trace a full register copy to the receiving
      argument. Exercise the whole pipeline with a lifted PC write.
  - [x] **RECOVER-1c** Check guarded loads in `VoidReturn` against the
    result and argument slots. Cover alternative exits, a live second
    result and a call that may return a value.
- [x] **RECOVER-2** Recognize allocation wrappers by verified allocator calls
  and argument forwarding. Move body recognition out of `Radare2Client` (§§1–2).
  Cover both ways the client obtains a body. An analyzed function has a
  known extent. A bounded probe of an unanalyzed symbol needs evidence
  of the wrapper's end. Keep explicit prototypes authoritative.
  - [x] **RECOVER-2a** Decode the tail jump to `calloc`. Check the size
    copy, unit count, result storage, import and end of the wrapper.
  - [x] **RECOVER-2b** Verify the size spill and reload, frame bounds,
    saved registers and return path for `malloc` and `calloc`.
- [x] **RECOVER-3** Recover balanced temporary stack storage in
  `CRecompilePass` from effects. Reject unmatched or aliased accesses (§2).
- [x] **ABI-6** Migrate clients that omit the register profile to explicit
  result roles or call storage. Preserve nested call folding and retire the
  remaining default result spelling for those clients (§2).
- [x] **ABI-7** Replace the remaining `x0` gates for counted and
  CoreFoundation varargs. Test register and stack tails on the same
  architecture. Include missing metadata and differing caller and callee
  conventions. `passesVarargsInRegisters` currently recognizes only two
  argument names. A negative answer cannot prove a stack tail.
  - [x] **ABI-7a** Use the callee's evidence before
    dropping register arguments. Check stale register values and verify
    each consumed spill in [callsite tests](../test/callsite-analyzer-test.ts).
  - [x] **ABI-7b** Use the actual outgoing stores at the call. Check
    the ARM64 reduction in [CountedVarargs](../src/semantics/CountedVarargs.ts)
    against the caller's slot width and count.
  - [x] **ABI-7c** Check format calls lacking a summary. Resolve the
    format position once and keep a missing fixed argument distinct
    from an unnamed stack argument.
- [x] **ABI-8** Derive integer and floating argument slots from the
  callee ABI. Remove the `rdi` and `rcx` test in `passesVarargsInRegisters`
  and the `xmm` names in generic format recovery. Compare mixed arguments
  under SysV and Win64, including a previous call result. Reuse the
  [printf parser](../src/semantics/Printf.ts) for width and precision
  arguments. Keep scanf pointer arguments separate.
  - [x] **ABI-8a** Share format argument classification with C integer
    casts. Check input suppression, dynamic widths and unsupported formats.
  - [x] **ABI-8b** Resolve the callee's register banks and interleave
    values in source order. Check shared positions and independent banks.
  - [x] **ABI-8c** Check stack overflow, missing slots and live compiler
    output. Keep previous call results single-use.
  - [x] **ABI-8d** Check the C type of a floating constant passed at the
    ellipsis. Compare a rebuilt call against the original.
  - [x] **ABI-8e** Check zero and full-precision floating literals. Share
    the immutable scalar reader across targets and check both byte orders.
- [x] **ABI-9** Trace an incoming floating argument through a wrapper to
  the first typed use. Clang's `dynamic(int, int, double)` still shows an
  undeclared register on both targets. Check a complete prototype, a
  forwarded argument and a clobber before adding a parameter.
  - [x] **ABI-9a** Check how the register profile represents scalar and
    vector aliases. Replace the name pattern in `IRBuilder.isFloatRegister`
    with evidence from the profile and the operand. Include a renamed
    floating bank and an integer register that matches the old pattern.
  - [x] **ABI-9b** Compare the recovered signature to the incoming reads
    on both ABIs. Only a shared-position convention can give a parameter
    index directly from a floating register index.

### P2 · Dataflow and representation

- [x] **FLOW-3** Keep a copy learned in the loop body or iterator from
  escaping unconditionally. Preserve copies of registers the loop leaves
  untouched. Check the different paths to the return in PACKET-2c.

- [x] **FLOW-1** Identify joins, loops or calls where reaching definitions
  lose a needed distinction. Evaluate SSA or memory versions against those
  examples before committing to another representation (§§5–6).
  - [x] **FLOW-1a** Test guarded and unconditional packet writes reaching a join in either order.
  - [x] **FLOW-1b** Test whether an old memory read can be replayed after an overlapping store.
- [x] **FLOW-2** Share liveness and observable-effect rules across
  `DeadCodeElimPass`, `PrologueEpilogueFilter` and `AstFixup` (§7).
  - [x] **FLOW-2a** Keep the wider definition live across a partial constant write.
    Test `mov rax, rdi; xor al, al; ret` with a 64-bit result, a known old
    value, a renamed register profile and a zero-extending control.
  - [x] **FLOW-2b** Trace untyped reads back to their producers. Start with
    the unresolved number in `InstructionMapper.mapSyscall`. Test known and
    unknown upper bits before retiring the alias fallback. Retain recovery
    in `syscall-ragg-bind-decoded-x86`.
  - [x] **FLOW-2c** Apply the partial write mask to copies. Test low and
    shifted bytes, an intervening write and a zero-extending control.
  - [x] **FLOW-2d** Require evidence for the full input address before
    marking an entry register read as a pointer. Check narrow aliases
    against a complete pointer and a pointer to a byte.
  - [x] **FLOW-2e** Keep loads and calls at the original partial write
    when only the wider result is observed. Start with
    `mov rax, rdi; mov ah, [rsi]; ret`. Test repeated reads and a store.
  - [x] **FLOW-2f** Derive narrow and wide reads from one saved result.
    Test `mov rax, rdi; mov ah, [rsi]; mov [rdx], ah; ret` and its
    low-byte counterpart. Add a second incoming edge and a write on
    just one path before relaxing the single-view check.
  - [x] **FLOW-2g** Share the overwrite rule between continuation reads,
    statement reduction and terminal store removal. Test shifted reads,
    partial writes and zero extension without first renaming registers.
    Remove the early architecture-specific width rewrite if the same
    sign-extension examples still recompile correctly.
- [x] **REGION-1** Restrict `Structurer` to control-flow regions and AST
  construction. Remove repeated work in call and condition recovery,
  declaration merging, simplification and type propagation. Keep operations
  that share a traversal together unless they need different ordering (§7).
  - [x] **REGION-1a** Share typed branch targets and use numeric successor
    addresses for back edges. An immediate used by a test can equal a
    block address without being a branch destination.
  - [x] **REGION-1b** Inspect all effects before combining exit tests.
    Cover writeback, conditional stores, operand-only stores and unknown
    effects. Keep ordinary register copies eligible.
  - [x] **REGION-1c** Keep an exit after an observable effect in the
    loop body even when the effect has a higher address. Check that the
    test dominates the latch. Stop at the header to exclude the previous
    iteration.
  - [x] **REGION-1d** Test preheaders on both sides of the loop, reversed
    guard polarity and an unrelated branch that spans the loop in memory.
    Preserve the distinction between a guarded and a bare post-test.
  - [x] **REGION-1f** Share Swift parameter layout, source labels and dispatch evidence between lifting and structuring.
  - [x] **REGION-1g** Fold return registers and remove consumed calls together. Preserve uses in finally clauses.
  - [x] **REGION-1e** Check short-circuit order for multiple exits with an
    unconditional back edge. The first test by address can differ from the
    first test reached from the header. Check a null guard before a load
    and an unmapped middle test.
- [x] **TYPES-1** Replace untyped instruction metadata and function contexts
  with typed facts. Consolidate type representations in `TypePropagator` (§§1, 8).
  - [x] **TYPES-1a** Remove explicit `any` from loop and condition recovery.
    Test register, literal and wrapped operands. Keep one typed marker
    for comparisons already consumed by a branch.
  - [x] **TYPES-1b** Retire the remaining CIL casts in recovery and
    its fixtures. Share call arguments with their call expression.
    Preserve null, type, token, throw, switch and indirect store facts.
  - [x] **TYPES-1c** Retire the eight remaining casts in `InstructionMapper`.
    Trace `javaType` and `csharpType` through hooks, clones and renderers.
    Check where a source spelling differs from `typeInfo.name` before
    merging fields. Test JVM booleans, Kotlin nullability and C# calls.
  - [x] **TYPES-1d** Check which string operators in lifted expressions
    have no AST equivalent. Handle those at the lifting boundary before
    removing the two operator casts in `ExprMapper`. Keep unrecognized
    operations visible.
  - [x] **TYPES-1e** Type the stored `tfj` prototype and `getFunctionType`.
    Keep the distinction between declared and inferred types, argument
    locations and source types when converting to a callable signature.
  - [x] **TYPES-1f** Retire the remaining 12 explicit `any` uses in
    `Structurer` and 15 in `PrologueEpilogueFilter`. Start with the return
    type of `getFunctionVars` and the stack variable lookup. Keep source
    field recovery and branch liveness covered separately.
  - [x] **TYPES-1g** Type the ABI-8 test fixtures. Share the empty
    metadata client where a test needs the concrete decompiler client.
    Keep partial host behavior visible in IR-only tests.
- [x] **AST-1** Define a single clone contract and test which fields can share
  references between original and clone (§8).
- [x] **AST-2** Share traversal and serialization field definitions. Verify
  switch `whereCondition` and `exhaustive` survive structured export (§8).
- [x] **CONFIG-1** Capture immutable options per invocation and pass relevant
  settings to each analysis. Test consecutive runs with different options (§8).
  - [x] **CONFIG-1a** Freeze analysis and host options across hooks and selected functions.
  - [x] **CONFIG-1b** Keep renderer construction consistent with the invocation.
- [x] **FACTS-1** Represent values supplied from outside the binary as facts
  with a storage, a scope, a strength and a source. Assumptions may fold
  code. Observations annotate values and propose targets (§5).
  - [x] **FACTS-1a** Attach `anal.gp` and `anal.roregs` to the entry value
    instead of every read. Start with a MIPS PIC prologue that recomputes
    `gp` from `t9`: reads after the write must use the computed value.
    Keep the V850, Dart pool and readonly alias cases in
    [fixed-register-test](../test/fixed-register-test.ts) passing.
  - [x] **FACTS-1b** Keep the source of a folded assumption. Render the
    symbol the address reaches and list the assumptions a function used
    in its header. Report a proven value that disagrees with an
    assumption and do not fold either.
  - [x] **FACTS-1c** Read one fact document at the boundary: configuration
    values, user hints, and records imported from a debugger dump or an
    r2frida session. Check malformed records, unknown registers, widths
    larger than the register and samples from a different module.
  - [x] **FACTS-1d** Rebase runtime pointers by module and base address.
    Strip arm64e pointer authentication bits in the architecture adapter
    and keep the raw sample for display. Test a sample from an unmapped
    module and one from the open file at a different base.
  - [x] **FACTS-1e** Use observed indirect targets in call and switch
    recovery without removing unobserved paths. Test a call with two
    observed targets, a jump table with one observed case and an
    observation that contradicts a proven constant.
  - [x] **FACTS-1f** Treat memory dumps as observations of one moment.
    Use them to name the object a pointer reaches, never to replace a
    load. Bytes from non-writable sections stay proven.

### P3 · Language recovery and rendering

- [x] **LANG-1** Run CIL stack recovery once. Test both direct structuring
  and the full C# pipeline (§8). Reuse `sourceStatement` and
  `sourceCondition` for equivalent facts. Check that the expanded loop
  condition still consumes its producer exactly once. Keep fresh analysis
  possible after edits to the same IR function.
  - [x] **LANG-1a** Share the branch predicate and keep the expanded
    loop predicate paired with the producer it replaces.
  - [x] **LANG-1b** Share statement mapping, including stack operations
    whose result is already part of a source expression.
  - [x] **LANG-1c** Give the engine and direct structuring entry point
    one recovery run each. Test a second invocation after an IR edit.
  - [x] **LANG-1d** Switch output languages on the same IR. Keep the
    previous invocation's stack facts out of hooks and later passes.
- [x] **LANG-2** Give language recovery explicit extension points. Extract
  Swift orchestration and runtime cleanup from generic stages and move
  Kotlin semantic recovery ahead of rendering (§§1, 7–8).
  - [x] **LANG-2c** Prepare Kotlin slots and idioms before rendering.
  - [x] **LANG-2d** Group Swift passes by their pipeline dependencies.
  - [x] **LANG-2e** Move shared Swift and Objective-C cleanup to semantics and retain observable inputs.
  - [x] **LANG-2b** Reject a final transfer that changes data or contradicts the summary.
  - [x] **LANG-2a** Move the register and branch checks in `recoverSwiftEqualityThunk`
    out of IRBuilder. Preserve the [witness and alias checks](../test/swift-equality-thunk-test.ts)
    and require evidence of a transparent transfer before forwarding.
- [x] **LANG-3** Eliminate resolved local jumps before rendering. Keep the
  option loop in `/bin/ls` and test both structured output and explicit
  transfers (§7).

The original 15–25% estimate for reducing core analysis and structuring code
depends on how many duplicate implementations can be removed. Track deleted
implementations and feature coverage together.

### Follow-up work

Track these findings separately from the 38 original decisions. Each
change starts with a failing example or redundant code that can be removed.

| Priority | Finding and progress | Next check |
| --- | --- | --- |
| 1 · Done | C pointer and scalar widths now come from the target tables for typed memory. Stack arrays, ordinary arrays and reconstructed fields share the stride calculation. | Keep the [target layout tests](../test/target-layout-test.ts) for ILP32, LP64, LLP64 and missing widths. See the [limits below](#width-and-identity-review). |
| 2 · Done | Go, Hermes, ARM VFP, Swift ABI, Dalvik cleanup and C++ selectors use typed operands. | Keep reads, storage and copied effects distinct. Test matching text with conflicting provenance, widths and targets. |
| 3 · Done | Struct layouts, register profiles, loader symbols, flags and strings are decoded at the radare2 boundary. | Keep cache invalidation and malformed row tests. Require exact addresses for managed methods and matching byte lengths for packed strings. |
| 4 · Done | The architecture model supplies flag width, literal pool behavior and VFP support independently. Secondary lifters use `EsilParser.forArch`. | Check renamed registers, unrelated profiles with overlapping names, and wrapper flag writes on wide targets. |
| 5 · Done | Read walks, writable slots and statement lists share one structural child enumerator. | Keep [traversal tests](../test/ast-traversal-test.ts) for guards, composite fields, nested handlers, shared tuples and edits to pending slots. |
| 6 · Done | An absent `conditionalCall` means unconditional execution. Guarded calls carry an IR expression, including `UnknownValueExpression` for a missing predicate. | Preserve explicit and unknown guards through direct and indirect transfers and argument recovery. |
| 7 · Done | The renderer audit moved shared effects, JVM slots, managed call layouts, loop control, local facts, Vala names and Swift witness analysis into reusable components. | Recheck [stage dependencies](#renderer-audit--stage-dependencies) when a hook, target layout or recovery pass changes. |
| 8 · Done | AST values, declarations, signature parameters and results use `TypeInfo`. Passes reuse the C shape associated with each value. See [TYPE-1](#type-1--one-type-value). | Keep [shape](../test/c-type-shape-test.ts) and [renderer](../test/source-type-matrix-test.ts) tests for target widths, signedness and qualifiers. Compare all specs in the next full run. |

## 10. Decision log

### LANG-3 · Eliminate local jumps before rendering

On Darwin arm64, Swift output for `/bin/ls` main had 81 `__reflow_label`
and 95 `__reflow_branch` calls. Many option cases jump back to the same
header. [Loop recovery](../src/structurer/LoopRegions.ts) charged each
synthetic `continue` against its limit on copied basic blocks. Even when
the loop fit, expanding shared paths after the loop exceeded that limit
and discarded the recovered switch. Count real blocks, keep the proven
loop, and leave the remaining edges for the usual branch passes.

[Renderer selection](../src/codegen/Renderers.ts) chooses the policy once
per function. With `pdqe.gotos=auto`, Swift, JavaScript, Java, Dart and Rust
can use named scopes. Python, Kotlin and Vala use ordinary conditions and
loops. Other renderers, including the structural exports, keep their existing
behavior. `false` requests elimination everywhere and `true` disables the
final pass. Both settings leave earlier return-tail inlining under the
independent `pdqe.inline.gotos` limit.

[Goto elimination](../src/structurer/GotoElimination.ts) runs after language
recovery and before the render hook and diagnostics. This keeps transfer
targets and source addresses available to every renderer.

1. Fold jumps to the next statement or a common continuation into ordinary
   branches. For overlapping forward skips, Swift can leave a labeled
   `do` block with `break`. Move escaping declarations outside the block
   and evaluate each initializer on its original path.
2. Recover simple back edges as loops. For a cycle with multiple entries
   or a jump into another arm, assign a local state to each continuation
   in the affected region. Forward-only transitions need one sequence of
   tests. Backward transitions repeat it until the state reaches zero.
3. Keep ambiguous labels, indirect targets and missing destinations
   visible. Decline a dispatch that would cross an exception handler or
   require recreating a pattern binding.

Copying a short path ending in `return` already works within the inlining
limit. Increasing it for the option parser duplicates large shared tails.
Swift `defer` would also run on other exits from its scope and could move
effects past a return expression. Reserve it for proven cleanup paths.

The [system test](../test/bin/system/bin-ls-swift.yaml) checks one option
loop, one `getopt_long` call and a switch without helper calls or a state
variable. [Execution tests](../test/goto-elimination-test.ts) check call
order across both entries of a cycle, overlapping skips, switch fallthrough
and loop steps. [Switch tests](../test/swift-switch-regions-test.ts) keep
the switches on either side of a cycle outside its dispatch.

On the same binary all eight automatic backends emitted one option loop
and no `__reflow_` helpers. C retained 64 gotos by default and none with
`pdqe.gotos=false`. This stage added 701 net production lines and 404
test lines.

### ABI-1 · Isolate function roles during lifting

At `0c782d0` all 246 unit files and 232 integration specs passed, yet a
preceding custom convention removed the next function's argument.
[IRBuilder](../src/analysis/IRBuilder.ts)
now loads the register profile once per selection and derives an
`ArchModel.copy()` for each function. The disassembler uses the same local
model. This keeps physical overlap indexing shared and avoids a growing list
of roles to reset.

[Function convention tests](../test/function-convention-test.ts) reproduced
the failure before the change. The same selection now retains its argument
with both real and synthetic names, including after an explicitly empty
dynamic convention. The build, focused type check and all 246 unit files
passed. All 232 integration specs passed on `7e1ba2d`. ABI-3 tracks the
broader type and ownership split.

### ABI-2 · Register preservation

[ConventionDatabase](../src/r2/ConventionDatabase.ts) reads `tcck` once per
metadata snapshot. Function and syscall lookups share that snapshot.
Invalidation refreshes the database without changing the model for a function
already being analyzed.

For a call instruction, use these facts in order.

1. An explicit instruction override wins, including an empty preservation list.
2. An exact callee summary supplies a named convention’s preservation list
   when it differs from the default convention.
3. Other calls use the default convention. If no usable preservation list
   exists, keep the compatibility rules in [ArchModel](../src/arch/ArchUtils.ts).
   The 32-bit numbered-register rule now excludes known 64-bit registers.

The default uses the existing compact representation for reaching definitions.
An override also accounts for unwritten function inputs. Xtensa calls and
interrupts explicitly request prototype evidence before implicit forwarding.
A preservation list alone carries no information about arity.

[Preservation tests](../test/abi-preservation-test.ts) cover assigned values,
entry values, aliases, renamed registers, metadata edits and unavailable or
malformed data. [Call recovery](../test/callsite-analyzer-test.ts) and
[Xtensa](../test/xtensa-semantics-test.ts) exercise both forwarding policies.
The register probes from §2 agree with radare2 on AMD64, Microsoft x64,
ARM64 and Swift on both targets. Additional samples of general-purpose
registers agreed on ARM32, PowerPC, MIPS, S390 and RISC-V. These probes
use real register profiles with synthetic calls.

The baseline and revised bundles produced byte-identical output for
`/bin/ls` main on Darwin ARM64, the x64 PE hello fixture, the AMD64 loop
and switch fixtures and four Swift functions.

`make test` passed, including 60 round trips with 336 rebuilt program runs
and the runtime checks. After cleanup, the final bundle passed all 232
integration specs and all 247 unit files passed. Existing assertions and
golden files are unchanged.

### IR-1 · Structural value equality

At `7da08b2`, reversing the predecessors of a join changed which load width
survived and whether a register was treated as a parameter. The ESIL parser
also selected a branch's load width for a temporary and for the flag result.

[ValueEquality](../src/ir/ValueEquality.ts) now compares IR values for both
the [ESIL parser](../src/r2/esil.ts) and [reaching definitions](../src/passes/ReachingDefsPass.ts).
The same rule applies when merging paths and when deciding whether a block
needs another analysis pass.

- Compare the operation, operands, arithmetic and address semantics. Normalize
  memory widths to bits. Distinguish an entry read from a read made at a
  specific instruction, including when a register forms part of an address.
- Freeze inputs to lifted and operand-only assignments consistently. Preserve
  the original machine facts when substituting a known value.
- Keep opaque producers distinct. A fresh allocation can have the same
  description and inputs as another allocation. Reprocessing the same
  instruction retains its producer identity so loops can converge.
- Visit each pair of shared subexpressions once per comparison. Keep this
  state local because later analysis can change an expression.

[Join tests](../test/reaching-defs-test.ts) vary block insertion and
predecessor order independently. Conflicting inputs become unknown in all
four cases. Equivalent 8-byte and 64-bit loads still agree.
[ESIL tests](../test/esil-parser-test.ts) exercise both branch-local states.
[Value tests](../test/ir-value-equality-test.ts) cover nested reads, integer
semantics, distinct producers and 40 levels of shared operands.

All 248 unit files passed. The main integration run passed 227 specs and
skipped five Hermes cases. All five passed separately with local HBC plugins
built against the current radare2 ABI in a temporary directory. The 24 DEX
and five Hermes outputs matched `7da08b2` byte for byte, as did the eight
native samples from ABI-2. `make test` also passed all 60 round trips
(336 rebuilt program runs) and the remaining runtime checks.

This comparison establishes structural agreement. It cannot prove that
two loads see the same memory version across an intervening write. IR-2
addresses indexed stack slots, STORAGE-1 covers aliasing, and FLOW-1 covers
memory versions.

### IR-2 · Require a fixed address before consuming a stack store

At `0fa0b1a`, the indexed write in §6 reached the call as `esp:0 = 42`.
Adding a fixed store of 7 after it produced the correct call but still lost
the indexed write. Prologue cleanup searched the printed address for a
stack register and discarded the entire statement.

[IR](../src/ir/IR.ts) now defines a fixed displacement as a safe integer
relative to one base register, with no index or address mask. The target
profile supplies the register's role. The shared decoder for simple
two-operand stores replaces the private one in `CallArgRecovery`. Dataflow
and rendering can now use it when the lifted expression is missing.

- [Reaching definitions](../src/passes/ReachingDefsPass.ts) drop remembered
  memory values on an indexed or masked write, including a conditional one.
  Register definitions survive.
- [Stack scans](../src/structurer/StackSlot.ts) stop at a dynamic stack
  write. A later fixed store still supplies an argument. An earlier store
  might have been overwritten. Variadic recovery also checks copies of the
  stack pointer.
- [Prologue cleanup](../src/structurer/PrologueEpilogueFilter.ts) checks
  the address expression structurally before discarding a frame store.
  The V850 runtime test caught a second case when this change exposed two
  aligned register saves. Recognize an aligned push only when the same
  instruction decrements the stack pointer by the stored width and masks
  that pointer to the corresponding alignment. The address still cannot
  supply a fixed argument.

[Call tests](../test/callsite-analyzer-test.ts) cover both store orders,
renamed registers, operand-only and conditional writes, and recovery with
and without snapshots. [Slot tests](../test/stack-slot-test.ts) check that
indexed and masked references cannot take a fixed local's name.
[Prologue tests](../test/prologue-filter-test.ts) distinguish the aligned
save from unrelated masked writes and indexed stores.

Six in-memory 32-bit x86 examples also passed through `pdq`. Both store
orders kept the indexed write. With a fixed first argument of 5, writing
42 to `esp + ecx * 4 + 4` previously yielded `foo(5, 42)`. It now yields
`foo(5)` and keeps the write. A real store of 7 to `esp + 4` still yields
`foo(5, 7)`.

The build and focused type checks passed. All 248 unit files and 232
integration specs passed, including five Hermes cases with local HBC
plugins. The eight native samples from ABI-2 and 34 integration outputs
matched `0fa0b1a` byte for byte. All 60 round trips passed across 336
rebuilt program runs. The runtime checks passed, including the V850
save and restore sequence. This stage added 60 net production lines.

This invalidation can forget unrelated memory values. STORAGE-1 tracks
selective invalidation based on overlap and aliasing. ABI-4 still owns
argument layout and stride.

### ABI-3a · Physical register identity and function roles

At `2fe4d15` an argument and a receiver naming different views of the
same register occupied two slots. Replacing the complete result list
left the old result registers active in some queries.

[RegisterProfile](../src/arch/RegisterProfile.ts) reads physical facts once.
It groups register views by bank and numeric bit offset. Explicit aliases
and equivalent views share one group object. A shifted view can overlap
the group without sharing its identity. Negative offsets carry no storage
location. Group identities are local to the profile.

[ArchModel](../src/arch/ArchUtils.ts) shares this read-only index across
functions. Only the role assignment, missing width aliases and temporary
registers vary. Argument lookup uses a group-to-slot map and preserves the
first slot for a repeated alias. A scalar result override keeps secondary
slots. An explicit list replaces the ordered results and membership
together. The existing mutating API replaces the local roles for callers
that still use it.

[Profile tests](../test/arch-model-test.ts) cover renamed roles, distinct
physical locations, sentinel offsets and alias-equivalent receivers.
The build, focused type checks and all 248 unit files passed. ABI-3b
tracks pipeline integration and the full regression run.

### ABI-3b · Share resolved function and call roles

The [pipeline test](../test/function-convention-test.ts) gives a function
two return words, an error register and no inputs. At `2fe4d15` the pipeline
read the register profile three times and the calling convention twice.
Dead code elimination lost the second word and the error and kept a write
to the profile's old result register. The same test now reads each source
once, keeps both outputs and the error, and returns 6.

[FunctionArchitecture](../src/analysis/FunctionArchitecture.ts) associates
the resolved model with the lifted IR object in a weak map. Two lifts at
the same address can use different metadata. This keeps host state out of
serialized IR. Each transformation shares one model across passes and
structuring, with fresh temporary registers and helper caches. Hand-built
IR can supply its own convention or obtain one from the host. Go recovery
uses the declared argument count to exclude profile defaults and any
separate receiver. The radare2 adapter owns the `dyncc:` spelling.

An instruction's own storage takes priority over a callee convention.
Explicit register inputs override a stack-based caller. An ordinary scalar
result still allows a prototype to select the floating-point register bank.
[Call preservation](../test/abi-preservation-test.ts) honors explicit lists.
Otherwise, result and error writes invalidate even normally preserved entry
values. [Call recovery](../test/callsite-analyzer-test.ts) checks both
snapshot and scan paths.

The build, focused type checks, 248 unit files, 232 integration specs
(zero skips), runtime checks and 60 round trips across 336 rebuilt program
runs passed. Eight native samples and 34 integration outputs matched
`2fe4d15` byte for byte. Both parts of ABI-3 together added 118 net
production lines. Register names remain at metadata boundaries and for
unknown registers without a physical identity. ABI-5 tracks the remaining
alias and result assumptions in type propagation and frame filtering.

### ABI-4 · Stack argument vectors

The only production caller of [StackArguments](../src/analysis/StackArguments.ts)
was the Linux `socketcall` expansion. Its selector table supplied the count,
yet the shared analysis also rejected every vector over six words and every
word wider or narrower than four bytes. A seven-word example reproduced
the missed recovery.

The [syscall adapter](../src/arch/Syscalls.ts) now checks the OS, selector,
calling convention and word width. It supplies a typed `StackArgumentLayout`
with the base register, first byte offset, signed byte stride and slot count.
The mapper retains the original call when evidence is incomplete. Linux
expansion still requires a matching 32-bit convention. New vector formats
can reuse the analysis without changing its target rules.

The scan indexes complete stores by exact word-width offsets. It invalidates
overlaps on partial writes, preserves integers above the safe JavaScript
number range, and rejects layouts that reuse addresses after wraparound.
Work is bounded by the available stores in the last 256 instructions of
one block. Each slot still represents a full ABI word.

[Vector tests](../test/stack-arguments-test.ts) cover padding, descending
order, address wrap and exact 64-bit values. A separate generated probe
passed 1,440 checks on 16-, 32- and 64-bit layouts and partial overwrites.
The build, focused type checks, 248 unit files, 232 integration specs
(zero skips), runtime checks and 60 round trips across 336 rebuilt program
runs passed. Eight native samples and 74 integration outputs matched
`2fe4d15` byte for byte. This stage added 43 net production lines.

### ABI-5 · Type facts and result storage

[TypePropagator](../src/analysis/TypePropagator.ts) now uses the function's
model for register identity, width and zero extension. The architecture
adapter owns the fallback spelling rules. A zero written to a whole register
is visible through its narrower views. A partial write needs evidence of
zero extension to establish a full-width zero.

Constant lookup examines only the requested register's aliases. A caller
supplying custom equality without an alias index still gets a full search.
In a probe with 1,000 unrelated zero-valued locals and a shared wide and
narrow view, `5403a9d` called `sameRegister` 2,002 times. Indexed lookup
called it once. Both inferred `char *`. The [flow test](../test/type-flow-state-test.ts)
checks that unrelated names never reach the comparison.

[Call folding](../src/structurer/PrologueEpilogueFilter.ts) honors explicit
storage first. A supplied profile containing a register named `x0` without
a result role now leaves an unrelated read of that register intact. A
native void call can still overwrite the ABI result register. The
[live-out test](../test/call-result-liveout-test.ts) distinguishes this
from managed calls that preserve register values.

Removing the fallback for clients with no profile at all broke the
[nested call test](../test/prologue-filter-test.ts). Keep that compatibility
default in `ArchModel` until ABI-6 supplies the missing evidence. Generic
type propagation and call folding no longer choose an architecture by name.

The build, focused type checks, 248 unit files, 232 integration specs
(zero skips), runtime checks and 60 round trips across 336 rebuilt program
runs passed. The native void-call fix also restored the x86
`crackme-parell` fixture. Including that case, 75 integration outputs and
eight native samples matched `2fe4d15` byte for byte. ABI-5 removed one
net production line. ABI-3 through ABI-5 together added 160.

### STORAGE-1a · Storage relations and load forwarding

At `b88e320` a store at offset 0 erased an adjacent eight-byte value at
offset −8. Conversely, a load with a different address width or frozen
base read could reuse a value under the same text key.

[Storage](../src/ir/Storage.ts) uses the existing register and memory
operands. Temporary registers have their own identity. The profile supplies
physical aliases and stack roles. An address also retains the base and index
read sites, index extension, scale, mask, displacement and address width.
Two different pointers can reach the same memory, including the frame.

- Exact storage requires matching extents. Only exact storage permits
  forwarding a complete value.
- Overlap requires evidence of shared bytes. For equal address terms,
  compare both modular distances at the target address width.
- Possible aliasing includes uncertainty. Unresolved widths, unrelated
  pointers and masks that can collapse offsets prevent a disjointness proof.

[Memory lifting](../src/passes/MemoryLiftingPass.ts) uses numeric offsets
to find candidates, invalidates possible aliases and keeps disjoint stores.
It still forwards only fixed stack locations. Structural IR comparisons
share the address and register-read tests. FLOW-1 evaluates memory versions.

[Storage tests](../test/storage-test.ts) check symmetry, shifted registers,
indexed addresses, masks and wraparound. [Lifting tests](../test/memory-lifting-test.ts)
cover the adjacent words and incompatible reads. The call-effects fixture
now declares its initially empty CFG successor list as numeric so it type
checks before the loop test adds its edge.

The build, focused type checks, 249 unit files, 232 integration specs
(zero skips), runtime checks and 60 round trips across 336 rebuilt program
runs passed. Eight native samples and 75 integration outputs matched
`b88e320` byte for byte. This stage added 99 net production lines.

### STORAGE-1b · Typed reaching definitions

A 16-bit store at offset 6 used to leave the full 64-bit value at offset 0
available. [Reaching definitions](../src/passes/ReachingDefsPass.ts) now
invalidate the overlapping word, including for conditional writes, and
retain the word at offset 8. Overwriting a base register invalidates slots
that depended on it.

Each analysis interns fixed locations by numeric displacement and storage
identity. The register and memory maps share the merge algorithm. Only
registers have implicit entry values. Two paths storing 7 at the same
address agree when their units normalize to the same width. A four-byte
store and an eight-byte store disagree. An operand-only IR copy with no
explicit store operation takes its width from the source operand.

[DefinitionState](../src/passes/DefinitionState.ts) exposes complete words
to call recovery, Go and Rust through numeric offset maps. Existing clients
can inspect and edit `snapshot.mem`. Only this compatibility view needs
`base:offset` text. Hand-built maps lack width metadata. Reading a generated
map retains width checks. The [tests](../test/reaching-defs-test.ts) vary
predecessor order and edit an instruction after analysis to check that its
snapshot retains the original location.

The first build passed 249 unit files, 232 integration specs, runtime
checks and all 60 round trips. Eight native samples and 75 integration
outputs matched `b88e320` byte for byte. The later snapshot isolation
fix passed the focused type checks and six relevant unit files. The full
STORAGE-1c run includes that fix. This stage added 142 net production lines.

### STORAGE-1c · Partial outgoing stack writes

On a 32-bit stack, store 7 at offset 0, then write the 16-bit value 42 at
offset 2 or 0. The old scan produced `foo(7)` or `foo(42)` and both stores
disappeared. Neither value accounts for all bytes reaching the call.

[OutgoingStackSlots](../src/structurer/StackSlot.ts) checks writes from
the call backwards. Fixed and variadic recovery require an aligned word
of the ABI slot width with no later overlapping write. Both use the ABI
stride. The per-function recovery records which instructions the prologue
filter must keep. Leave the argument unresolved until an analysis can
reconstruct the complete value.

A proven copy of the stack pointer refers to the same outgoing area.
Comparing the copy as an unrelated pointer lost the first of two adjacent
arguments. Follow same-width register copies back to their source, stopping
at a stack change. [IR store references](../src/ir/IR.ts) also supply the
source width for bare register and constant copies. A decoded store can
truncate its source and still needs an explicit width.

[Call-site tests](../test/callsite-analyzer-test.ts) exercise both offsets
with and without snapshots, check the rendered stores with `esp` and a
renamed `top` register, and cover adjacent, overlapping and stale pointer
copies. The cdecl fixture now declares its four-byte stores in bytes.
The IR constructor defaults to bits. Existing assertions are unchanged.

A separate check compared the three storage relations with explicit byte
sets for all 1,048,576 pairs of starts and widths in an eight-bit address
space using widths of 1, 2, 4 and 8 bytes. All agreed, including wraparound
and equivalent negative displacements.

The optional native tests uncovered two compiler limitations. At
`b88e320` CFabric rejects `this` in default parameter values in
`ArchModel`. The new replay maps also use unsupported generic class
and type alias syntax. NATIVE-1 tracks both issues.

The build, focused type checks, 249 unit files, 232 integration specs
(zero skips), runtime checks and 60 round trips across 336 rebuilt program
runs passed. Eight native samples and 75 integration outputs matched
`b88e320` byte for byte. This stage added 82 net production lines.

### NATIVE-1 · Storage parity with CFabric

The compiler pinned by CI (`f36e5760`) failed to compile the original
ESIL, operation, reaching-definition and switch suites at `b88e320`.
The first three now pass with and without optimization. The new
`make test-cfabric-storage` target also runs under `test-cfabric-parity`.
Ten of eleven comparisons passed. NATIVE-2 tracks the switch failure.

Resolve the profile defaults inside `ArchModel` methods. Use top-level
generic functions for joins and invalidation. The replay factory keeps
each input map's key type while sharing a single implementation. The
long-arm test spells out its comma separator for the native runtime.

The pinned compiler lacks `Object.is`. [Structural equality](../src/ir/ValueEquality.ts)
implements its numeric behavior for the two IR constant types. The
[tests](../test/ir-value-equality-test.ts) distinguish signed zeros,
equal NaNs and number versus bigint. The build, 249 unit files, 232
integration specs (zero skips), runtime checks and 60 round trips across
336 rebuilt program runs passed. This stage added 24 net production lines.

### NATIVE-2 · A shared integer reader for tables

The original [ARM64 jump table reader](../src/passes/Arm64JumpTable.ts)
selected four different `DataView` methods. The CI compiler lacks the
64-bit signed read. [Read-only tables](../src/passes/ReadOnlyTablePass.ts)
already handled wide entries, but allocated and sometimes reversed a
slice for each one.

[Integer semantics](../src/ir/IntegerSemantics.ts) now reads a complete
byte range in either order and interprets the bits at the requested width.
Both passes derive width, signedness and byte order once per table. Only
the ARM64 reader decides which loads encode compact instruction counts
and which encode signed byte offsets. It checks the load scale and rejects
unsafe or misaligned destinations.

[Integer tests](../test/integer-semantics-test.ts) cover sign bits in
both byte orders from 8 to 128 bits and reject incomplete ranges. A
separate comparison with `DataView` agreed on 16,384 signed and unsigned
reads at 1,024 offsets for 8-, 16-, 32- and 64-bit integers.
[Switch fixtures](../test/switch-recovery-test.ts) build fresh CFGs for
each case. This removes the native runtime dependency on `structuredClone`
and keeps all 59 assertions.

All eleven `make test-cfabric-parity` comparisons matched Deno with
optimizations enabled and disabled using CI's `f36e5760` revision.
The separate `test-cfabric-tables` target also passed in both modes with
the newer local compiler. The CI pin is unchanged.

The build, focused type checks, 249 unit files, runtime checks and 60
round trips across 336 rebuilt program runs passed. All 232 integration
specs passed with zero skips. The four BatteryLife specs ran separately
against the same bundle, and the combined spec list matched the full run.
Eight native samples and 75 integration outputs matched `b88e320` byte for
byte. This stage added five net production lines. STORAGE-1 and both
native stages together added 352. VALUE-2 still owns removal of the
overlapping call and return scans.

### LIFT-1a · Recognize zero writes from register reads

The decoded operands of ARM64 `eor x0, x1, x1, lsl 1` list the same
source twice. ESIL retains the shift. The old return mapper guessed zero
from the names. The same bytes now produce `arg1 ^ (arg1 << 1)`.

[One expression check](../src/ir/ValueEquality.ts) serves input discovery
before lifting, the builder's existing assignment loop and constant
propagation. It compares the read point, register view and observed bits.
Mixed widths require an exact low mask. Only the source of the proven
assignment changes, so other writes retain their order and widths. This
removed the return shortcut and the mnemonic classifier, saving 33 net
production lines. No instruction descriptor or additional pass was needed.

The two- and three-operand controls still return zero. Clearing the low byte
of `0x1234` returns `0x1200`. With a parameter supplying the upper bits,
both builds still return zero. The IR retains the byte width and the return
mapper still reads the wide register. AST cleanup drops the earlier write,
then forwards the byte across all aliases. This is the reproducer for FLOW-2a.

The build, 249 unit files, runtime checks, 60 round trips (336 executions),
232 integration specs and all 11 native parity checks passed. Eight native
samples matched `bbaa282`. Of 75 integration outputs, 73 matched exactly.
Earlier constant folding reduced two x86 arithmetic expressions to `1`
and `21` with the same machine-width results. No golden files changed.

### FLOW-2a · Preserve the rest of a register after a partial constant write

The prologue filter had two scans for reads before an overwrite. The
control-flow-aware one already distinguished overlap from a complete
definition. Both callers now use it. Parameter copies reuse the AST walker
and the same collection of assigned registers as temporary propagation.

The profile establishes which bits a view covers. Two children of the
same parent may start at different bits. [Reaching definitions](../src/passes/ReachingDefsPass.ts)
and [AST propagation](../src/structurer/AstFixup.ts) now use the same
[mask and inserted bits](../src/ir/Storage.ts). On x86-64, clearing the low
or high byte of a copied argument gives `a & -0x100` or `a & -0xff01`.
A typed wide read with no known prior value keeps the register update
explicit. The incoming upper bits remain unknown. In a standalone
`xor al, al; ret` with a 64-bit result the pseudocode can therefore
still reference an uninitialized register.

Two regressions narrowed the rule. A floating-point literal can travel
through a wider lane. Treating its encoding as an integer update broke the
C++ round trip for `throw -1.25f`. Also, some unresolved call arguments
arrive at the AST without a width. Dropping all alias lookup lost a
recovered call number. FLOW-2b tracks this remaining fallback. Neither
case required a target-specific check in generic cleanup.

An independent byte-array calculation matched both IR and AST results in
1,044 cases covering 16-, 32- and 64-bit registers, shifted fields and
negative or oversized inputs. Eight native samples matched the starting
build. Of 75 integration outputs, only `syscall-ragg-bind-decoded-x86`
changed from LIFT-1a. Three register updates remain visible and one
redundant assignment disappeared. The recovered call numbers are intact.
This stage removed 63 net production lines, bringing the two-stage
reduction to 96.

The build, focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions) and all 11 native parity checks passed. All 232
integration specs passed with zero skips. Three groups of 76 and the four
BatteryLife specs used the same build and matched the full baseline list.

### FLOW-2b · Separate an observed byte from the full argument

With renamed registers, writing `7` to a byte changed `consume(param)` into
`consume(7)`. The temporary cache already records complete views when the
write happens. Reading an arbitrary alias a second time bypassed that check.
Reads now consult their own view, including when a source type is missing.
Unresolved syscall registers retain their machine width independently of
parameter types.

One existing fixture relied on displaying a number with only the low byte
known. Keep that evidence on the existing syscall metadata as a display
hint. The C renderer labels the known width. The AST and recompilation
retain the live argument. Only a complete number can select a name, arity
or terminating call. [Tests](../test/syscall-lifting-test.ts) also cover a
shifted byte, a call barrier and a prior complete definition.

Only `syscall-ragg-bind-decoded-x86` changed in the output comparison.
It now shows the preserved upper bits and labels partial numbers. Keeping
display evidence separate from a proven value accounts for most of the
additional code. No additional pass or register table was needed.

### VALUE-1a · Fold integer expressions before AST mapping

The register path used an evaluator in `LinuxSyscalls` for snapshots and
another in `InstructionMapper` for mapped AST nodes. Both could lose the
operation's width. An unsigned eight-bit `250 + 47` must select `41`, and
floating-point `40 + 1` provides no integer selector.

[IR constant folding](../src/ir/ConstantFolding.ts) now answers both
queries without mutating the input. The mapper accepts only exact numbers
for table indices. This deletes the AST evaluator and moves arithmetic
out of the Linux prototype table. No change to snapshot availability,
call barriers or local scan limits was needed.

An independent check of 8,640 nested integer expressions agreed for
signed and unsigned widths from 8 through 128 bits. The same probe in a
32-bit stack slot returned `297` for both the eight-bit sum and floating
addition. VALUE-1b tracks that separate loss of information.

### VALUE-1b · Apply operation width before slot width

[Stack argument recovery](../src/analysis/StackArguments.ts) tracks stack
offsets and copies as well as integers. It can keep those local rules and
pass the existing operation type to the same integer folder as VALUE-1a.
Only the final store converts the result to the slot width. Floating-point
inputs stay unknown, including subtraction of a register from itself.

The [stack tests](../test/stack-arguments-test.ts) now recover `41` for
the eight-bit sum in a wider slot, both directly and through a register.

A separate copy probe exposed two failures after `mov rax, rdi`. Writing
`al` from `sil` replaced the entire return value. Writing `ah` from `dl`
lost the write. FLOW-2c needs the same bit range for both sources.

### FLOW-2c · Preserve the other bits when copying a register

[Storage](../src/ir/Storage.ts) computes the mask and shift from the
register profile once per view. Reaching definitions still need two
known constants to compute a value. AST propagation can also express a
copy. It leaves one assignment to the widest observed view at the write
site if a later definition or join prevents substitution.

The insert mask operates at the destination width. Giving it the source
width let the C renderer drop `b & 0xff` for a 64-bit argument read
through its low byte. The [regression test](../test/prologue-filter-test.ts)
checks the generated expression as well as the AST with renamed registers.

The byte-array check passed 1,044 constant and 1,044 copy cases. Five
recompiled x86-64 examples covered low and high bytes, a word, successive
copies and a zero-extending write. All 100,000 results matched at
`-O0` and `-O2` with undefined-behavior checks enabled.

Changing only the input type to a pointer still lost the mask. The
address recovery path needs to distinguish an address from a read of
part of its storage. A separate load probe lost the high-byte write.
FLOW-2d and FLOW-2e track these at their respective producers.

### FLOW-2d · Require a complete address at function entry

[Address recovery](../src/analysis/AddressRecovery.ts) used the shared
starting bit of a register and its alias as proof of a pointer. An
eight-bit read acquired an eight-bit address. Later passes could then
treat a mask of 255 as preserving the whole pointer.

Check the read width against the parameter's register in the profile.
The [address test](../test/address-semantics-test.ts) uses a pointer to
a byte. Its pointee and its low register view both have eight bits.
Only a complete 32-bit read carries the address in this profile.

Rebuilt C for byte, word and conditional copies matched 524,288 checks
at `-O0` and `-O2` with undefined-behavior checks enabled. The inputs
covered all low 16-bit patterns using addresses within a real array.

### FLOW-2e · Keep the read at the write site

The same mask works for a load or call. When a single wider view is
observed, [temporary propagation](../src/structurer/AstFixup.ts) updates
that register in place. The assignment reads its old value and evaluates
the source once. Only constants and safe variable copies can supply a
merged expression for substitution at later uses.

[Tests](../test/prologue-filter-test.ts) count ordinary loads, hardware
reads and calls across two uses and check their order relative to a
store. Rebuilt C passed 655,360 checks at `-O0` and `-O2` with
undefined-behavior checks enabled. The conditional case also passed a
null pointer on the path that skips the load.

The read set covers the whole function. It can conservatively block
this rewrite when another view appears elsewhere. With a byte store
followed by a wide return, the low-byte example still loads twice and
the shifted example returns the original input. Both also failed on
`5d35dda`. FLOW-2f starts with these two cases.

### Verification for FLOW-2b through FLOW-2e

Each stage passed the build, focused type checks, 249 unit files, runtime
checks, 60 round trips (336 executions), 232 integration specs with zero
skips and 11 native parity checks. The integration groups used the same
build and their combined test names matched the full baseline list.

The sample comparison covers eight native functions and 75 integration
outputs per stage. The only output change is described in FLOW-2b.
Line counts show net changes relative to the preceding commit.

| Stage | Compared with | Production lines | Test lines | Identical samples |
| --- | --- | ---: | ---: | ---: |
| FLOW-2b | `89f5e2f` | +30 | +94 | 82/83 |
| VALUE-1a | `6c5984c` | −31 | +55 | 83/83 |
| VALUE-1b | `f4b878b` | +3 | +42 | 83/83 |
| FLOW-2c | `9e21812` | +20 | +47 | 83/83 |
| FLOW-2d | `488bb1d` | +2 | +6 | 83/83 |
| FLOW-2e | `5d35dda` | +9 | +46 | 83/83 |
| **Total** | `89f5e2f` | **+33** | **+290** | **82/83** |

### FLOW-2f · Read the saved register at each width

A byte load followed by a byte store and a wide return exposed two
failures. The low-byte sequence read memory twice and returned only
the byte. The shifted sequence returned the original word. Skipping
the load on one path could also leave the stored byte uninitialized.

The [register slice](../src/ir/Storage.ts) gives both readers and
writers the mask and bit position. Only writers need the profile's
zero-extension rule. When [AST propagation](../src/structurer/AstFixup.ts)
keeps a wider assignment, narrow uses extract their bits from that
register at the read site. The storage relationship survives a join.
The branch's computed value still expires there.

The [tests](../test/prologue-filter-test.ts) exercise both offsets
with renamed registers and a one-sided branch. Rebuilt C from four
x86-64 examples passed 1,310,720 checks at `-O0` and `-O2` with
undefined-behavior checks enabled. They compare the returned word and
stored byte, including overlapping pointers and a skipped null load.

Running the two cleanup routines directly on `whole = input`, a byte
write and `return whole` still drops the first assignment for a low byte
or the second for a shifted byte. FLOW-2g tracks these earlier decisions.

The build, focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions), 232 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `eef4bd5`. This stage added 21 net
production lines and 50 test lines.

### FLOW-2g · Use register coverage during dead-code elimination

A read of any overlapping bits can keep a write live. Only a write
covering every observed bit can discard the earlier definition.
[AST cleanup](../src/structurer/AstFixup.ts) and the [prologue filter](../src/structurer/PrologueEpilogueFilter.ts)
now use the same read query. Continuation analysis, statement reduction
and terminal store removal share one overwrite rule. They account for
both physical containment and the profile's zero-extension behavior.

This removes the early `rax` check and duplicate width renaming from
`Structurer`. The final naming step remains. Tests run both sweeps
before propagation on renamed registers. Three x86-64 sign-extension
examples still generated identical C and passed 393,216 execution
checks at `-O0` and `-O2`. The mixed-width checks from FLOW-2f also passed.

A separate loop probe paired a 32-bit counter at `frame - 8` with
initializers at `frame + 8`, at `frame + index - 8` and with a byte
write at `frame - 8`. The existing storage relation already distinguishes
all three. STORAGE-2a will keep that evidence through loop recovery.

The build, focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions), 232 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `8176a4c`. This stage removed 31
net production lines and added 46 test lines.

### STORAGE-2a · Keep one typed loop counter

[Loop recovery](../src/passes/LoopRecoveryPass.ts) now carries the register,
memory reference or numeric CIL local in `LoopInfo.counter`. Consumers of
`LoopFact` read `source.counter`. This replaces `initLocationKey` and
`iterLocationKey` and their parsers. The register profile supplies the
program counter role. Synthesis names the memory operand through the
existing stack slot map.

A 32-bit update at `frame - 8` accepts a matching initializer and rejects
the opposite displacement, an indexed address and a byte write. An
indirect update takes its access width from the store and its signed
displacement from the address calculation. Local zero survives the same
lookup. The strided loop test now fails explicitly on a missing element
width, fixing a type-check failure reproduced on `24334b8`.

The build, 14 focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions), 232 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `eef4bd5`. This stage removed 84
net production lines and added 73 test lines.

### STORAGE-2b · Follow the loop entry path to the last write

The old lookup skipped a byte store at `frame - 7` and selected an older
word at `frame - 8`. It also picked writes from unrelated blocks that
happened to have a closer address. Walk the unique predecessor chain
outside the loop. Stop at a join, a possible overwrite, a change to an
address register or an opaque effect. A call needs evidence that it
preserves the register. Leave memory initializers in place across calls.

Rejecting every conditional effect introduced a `goto` in
`switch-in-loop-Oz`. Its entry guard reads the counter and only writes
the program counter. Inspect destinations in both arms. A guarded write
to the counter invalidates the old value and cannot supply a new
unconditional initializer. The switch output again matches `5302d59`.

A CIL probe found both directions of error in the five-instruction
search. It accepted `l0 = 7` after a discarded sum and missed a real
`l0 = l0 + 1` separated from the store by four no-ops. The stack
recovery pass already knew the stored value in both cases.

The build, 14 focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions), 232 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `eef4bd5`. This stage added 27 net
production lines and 77 test lines.

### STORAGE-2c · Use the value consumed by the local store

[CIL recovery](../src/analysis/CilStackRecovery.ts) decodes short and long
local and argument forms in one place. A private `LocalRef` retains the
numeric index and distinguishes the address from the value even when
both print as `l0`. Stack joins, by-reference calls, constructors and
condition expansion use those facts. The store owns its instruction
address. Two stores of a duplicated value can have different addresses.

Loop recovery consumes `stackLocalWrite` in place of the untyped
`cilInstruction` flag and a second disassembly parser. A null value
marks stack traffic with no source local write. An absent field leaves
native IR analysis in control. A store reports whether the value
updates that local. Reversed subtraction and discarded arithmetic do
not qualify. Converted decrements and delayed stores still qualify.

An engine probe caught a second problem. After decrementing `l0`, the
generated condition subtracted one again. Expanding a self-dependent
definition also dropped updates from the body of a bare loop. Read
the stored local in both cases. The [engine test](../test/decompiler-engine-test.ts)
checks the generated countdown. The [if/else tests](../test/ifelse-synthesizer-test.ts)
now throw on unexpected operand mapping. Their previous callbacks
returned `undefined` and failed type checking on `390aed9`.

The CIL checks use synthetic instructions. A separate matrix covered
1,485 combinations of local indexes, operand forms, operations and
delays. The stack merger still compares printed expressions for
non-local values. LANG-1 tracks the second recovery run and duplicate
statement and condition fields.

The build, 19 focused type checks, 249 unit files, runtime checks, 60 round
trips (336 executions), 232 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `eef4bd5`. The mixed-width and
sign-extension probes passed again at `-O0` and `-O2`. This stage removed
27 net production lines and added 109 test lines.

### STORAGE-2d · Follow the address that reaches the update

The old lookup skipped every instruction except `lea`. It paired a stack
initializer with an increment through a newly loaded pointer and missed
the same increment through an unchanged copy. [Loop recovery](../src/passes/LoopRecoveryPass.ts)
now shares write checks with initializer lookup. Follow same-width
copies and fixed offsets in the update block. A partial write, an
ambiguous write or an unpreserved call stops the search. Check that the
final base still denotes the value used to compute the address.

[DisassemblyParser](../src/analysis/DisassemblyParser.ts) owns the
fixed-address text fallback. Structured operands win. The architecture
helper for address operands is shared with call argument recovery.
The store supplies the access width. Keep indexed and masked addresses
out of fixed-slot substitution. Extending this to earlier blocks needs
evidence that the same address reaches the update along every path.

With the x86-64 register profile and decoded operations from radare2,
all 13 synthetic sequences passed. Nine failed on `7d2a241`. They
covered copies, partial overwrites, a changed frame, a call, another
load, and increments and decrements. Type checking also exposed three
existing errors in two test fixtures on that commit. Keep the Hermes
metadata on the fixture and require explicit pointer facts.

A separate rendering probe turned a step of zero into one and rounded
`9007199254740993` down to `9007199254740992`. STORAGE-2e will remove
the independent step calculation in the synthesizer.

The build, 23 focused type checks, 249 unit files, runtime checks,
60 round trips (336 executions), 232 integration specs and 11 native
parity checks passed. All 83 sampled outputs matched `7d2a241`.
This stage added 30 net production lines and 124 test lines.

### STORAGE-2e · Keep the integer step separate from its displacement

The [constant adjustment](../src/ir/ConstantFolding.ts) query recognizes
`base + k`, `k + base` and `base - k`. It keeps the operator and literal
for arithmetic and supplies a signed offset only when the memory
operand can represent it exactly. Loop recovery, loop synthesis and
both stack address lookups in `ExprMapper` now agree. Frame identity
and access width still have to match.

An explicit zero cannot establish progress. If supplied to synthesis
it remains zero. The wide step `9007199254740993` retains its low bit.
Only a missing lift permits the architecture adapter to supply the
implicit unit step of a unary instruction. A lifted `1 - i` retains
its operands even when the display says `dec`. The decoder preserves
access width on fixed text operands and keeps undecoded indexed memory
out of the register path.

A branch probe then found that the back-edge scan used the first
operand even when the instruction had an explicit jump elsewhere.
At address zero this created a self-loop for a literal zero. It also
missed an explicit jump to zero when the operand was a register and
the graph lacked that edge. REGION-1a tracks both cases.

The build, 25 focused type checks, 249 unit files, runtime checks,
60 round trips (336 executions), 232 integration specs and 11 native
parity checks passed. All 83 sampled outputs matched `7d2a241`.
All 19 decoded address probes passed, including narrow destinations
and composed offsets. This stage removed 21 net production lines and
added 108 test lines.

### REGION-1a · Resolve the branch before classifying loop exits

[Condition recovery](../src/analysis/ConditionRecovery.ts) and
[loop recovery](../src/passes/LoopRecoveryPass.ts) now use the same
[branch target](../src/ir/IR.ts). Honor the decoded jump, including
zero. Only a sole literal representable as a safe integer can stand
in for a missing jump. Collect numeric destinations once per tail,
including decoded fallthrough edges. This supplements the candidates
without changing the CFG used to compute dominance.

One scan per loop identifies the branch back to the header, other
exits and preceding effects. Prefer the back edge over an earlier
break. Keep the containing block local to the scan so the public loop
facts do not acquire a reference back to the graph.

The loop facts matched `2725c6e` on 7,000 synthetic layouts with
consistent edges. They varied branch direction, guard, exit, block
order, calls, stores and target source. Tests also cover contradictory
operands, missing edges, duplicate edges and unsafe literal addresses.
A separate probe showed that a store followed by a register update in
one instruction still let a later break join the condition. REGION-1b
tracks the effect check.

The build, 32 focused type checks, 249 unit files, runtime checks,
60 round trips (336 executions), 232 integration specs and 11 native
parity checks passed. All 83 sampled outputs matched `7d2a241`.
This stage removed 147 net production lines and added 78 test lines.

### REGION-1b · Check every effect before combining exits

The last expression of a store with writeback updates the pointer.
Looking at it alone hid the store. [Loop recovery](../src/passes/LoopRecoveryPass.ts)
now uses the same destination walk for counter clobbers and possible
stores. Check both arms of a conditional effect and fall back to
operands when the lift is absent. A device read or an opaque effect
also keeps the following exit separate. Ordinary and guarded register
copies still permit a conjunction.

Moving the header from address 8 to 16 and the exit test from 16 to
8 then hid even a plain store. The code used the lowest effect address
to approximate execution order. REGION-1c tracks the reproducer.

The build, 32 focused type checks, 249 unit files, runtime checks,
60 round trips (336 executions), 232 integration specs and 11 native
parity checks passed. All 83 sampled outputs matched `7d2a241`.
The 7,000 layouts with ordinary calls, stores or pure blocks still
matched `2725c6e`. This stage added 8 net production lines and 52
test lines.

### REGION-1c · Check paths to the exit test

The [natural loop walk](../src/passes/LoopRecoveryPass.ts) already
visits all predecessors back to the header. Starting it at a side
test gives the blocks that can execute before that test in the same
iteration. Check instruction order inside the test block. A store on
even one incoming path keeps the break. A store that only runs later
in the latch cannot block the test. A path that reaches the latch
without passing the test rules out a conjunction, which the existing
dominator query can establish.

Of 7,000 synthetic layouts, 640 changed which tests combined. All
had reversed block order. The pass kept 160 exits after effects
separate and allowed 480 combinations previously blocked by later
effects. An independent check of the expected clauses and polarity
passed for all 7,000. Other loop facts were unchanged. The committed
tests cover a join with a store on one path and a bypass of the test
in both address orders.

Two address-order assumptions remain. With header 16, latch 32 and
exit 48, moving a preheader from 0 to 64 flips `entryGuarded` to false
and `postTested` to true. This also happens on `7d2a241`. Without a
conditional latch, the pass still takes the first exit by address as
primary. REGION-1d and REGION-1e track these separately.

An isolated build of this change on `941fb68` passed 32 focused type
checks, 249 unit files, runtime checks, 60 round trips (336 executions),
232 integration specs and 11 native parity checks. All 83 sampled
outputs matched `7d2a241`. This stage added 5 net production lines and
39 test lines.

### REGION-1d · Detect entry guards from the paths into the loop

[Loop recovery](../src/passes/LoopRecoveryPass.ts) now follows incoming
edges back from the header, stopping at loop members and exits. A guard
must dominate the header and only one of its targets can reach the
header on this iteration. When both arms rejoin before entry the loop
still runs at least once. Stopping at exits also handles an inner loop
that might run on the next outer iteration.

All 5,760 permutations of six block addresses, branch direction,
target source and skip versus rejoin passed. Half failed on `e7de38e`.
The 7,000 earlier layouts retained identical loop facts. A separate
three-test probe rendered `n && *p && p` for `n && p && *p` when two
blocks traded places. Omitting the middle predicate also dropped the
null check. REGION-1e covers both cases.

The isolated build, 32 focused type checks, 249 unit files, runtime
checks, 60 round trips (336 executions), 232 integration specs and
11 native parity checks passed. All 83 sampled outputs matched
`e7de38e`. This stage removed 6 net production lines and added 61
test lines.

### REGION-1e · Keep the short-circuit order of loop tests

The blocks that dominate a reachable latch form a chain. Use that
order for the tests, preserving instruction order in each block and
the priority of a conditional back edge. A bypassable exit stays in
the body. Stop combining at a different exit or an intervening effect
so a later load cannot move before its guard.

[Loop synthesis](../src/structurer/LoopSynthesizer.ts) now maps all
clauses with the same predicate recovery. If any clause is missing,
leave the branches intact. Previously the body removed every branch
even when the condition builder skipped a clause.

All six layouts produced `n != 0 && p != 0 && *p != 0` with one body
call. In the 7,000-layout check, 448 cases changed the primary test,
96 reordered additional tests and 192 stopped at an earlier exit.
All matched the expected order, polarity and exit. All 5,760 guard
layouts still passed.

The isolated build, 32 focused type checks, 249 unit files, runtime
checks, 60 round trips (336 executions), 232 integration specs and
11 native parity checks passed. All 83 sampled outputs matched
`e7de38e`. This stage removed 4 net production lines and added 78
test lines.

### LANG-1a · Pair the expanded condition with the store it consumes

[CIL recovery](../src/analysis/CilStackRecovery.ts) now produces the same
`sourceCondition` as other lifters. Only a substitutable local store
needs an `expandedCondition`. Keep its address beside the predicate.
Reuse the ordinary predicate when both expressions are identical.
Loop synthesis consumes producers for the clauses it actually folds.

The sequence `l0 = Next(); Consume(l0); brtrue l0` previously read an
unassigned local and delayed `Next()` until after `Consume`. Stop
substitution across calls, including by-reference calls. The C# engine
test checks the order and verifies that `Next()` runs once with or
without an intervening use.

Deno counted 736 explicit uses of `any` in `src/` at `e7de38e`.
This includes declarations and annotations as well as casts, so the
original count of `as any` alone is not comparable. This stage removed
15 in source and 8 in tests. `LoopSynthesizer` now has zero.

The isolated build, 32 focused type checks, 249 unit files, runtime
checks, 60 round trips (336 executions), 232 integration specs and
11 native parity checks passed. All 83 sampled outputs matched
`e7de38e`. This stage removed 7 net production lines and added 39
test lines.

### LANG-1b and TYPES-1b · Use typed statements and calls

[Stack recovery](../src/analysis/CilStackRecovery.ts) now uses the
existing statement and return fields. An absent field leaves ordinary
mapping in charge. A null statement marks a consumed instruction and
a null return records a void result. A returned null literal remains a
constant with its own literal kind. Keep the arguments on the recovered
call expression so constructor receiver removal happens once.

The AST carries indirect stores even when the target looks like a
variable. The write filter checks that a statement is an assignment
before reading that flag. Tests also cover metadata tokens, switch
selectors and thrown values. The last two remain IR facts.

This stage removed 67 explicit uses of `any` in source and 4 in tests.
CIL stack recovery, its focused test, the C# generator and loop recovery
all passed the rule with zero findings.

The isolated build, 32 focused type checks, 249 unit files, runtime
checks, 60 round trips (336 executions), 232 integration specs and
11 native parity checks passed. All 83 sampled outputs matched
`e7de38e`. This stage removed 5 net production lines and added 30
test lines.

### LANG-1c · Recover the evaluation stack once per invocation

The [engine](../src/engine/Decompiler.ts) needs the stack facts before
loop analysis. It now tells [the structurer](../src/analysis/Structurer.ts)
that recovery ran for this invocation. Direct callers still get fresh
facts, even if they pass loop information. A flag cached on the function
would go stale when a caller edits the same IR.

The [engine test](../test/decompiler-engine-test.ts) found two reads of
one string per decompilation. It now checks one read each through `cs`,
`csharp` and both direct paths, changing the pointer between calls.
Removing the last stack operation clears the old facts. The test uses a
typed pipe and removes four explicit uses of `any`.

After LANG-3 landed, the combined build passed 32 focused type checks,
250 unit files, runtime checks, 60 round trips (336 executions), 233
integration specs and 11 native parity checks. All 83 sampled outputs
matched `1d4c025`. This stage added 7 net production lines and 54 test lines.

### TYPES-1a · Read typed operands and record consumed instructions

[Condition recovery](../src/analysis/ConditionRecovery.ts) and
[instruction mapping](../src/structurer/InstructionMapper.ts) now use
the same [IR](../src/ir/IR.ts) readers for bare and wrapped names and
literals. These readers never use `toString()` to identify a register.
The architecture model decides whether a write aliases a predicate input.
Tests cover unrelated names for the same storage and similar names for
distinct storage. Memory widths use the IR's byte-to-bit conversion.

The [condition tests](../test/condition-recovery-test.ts) caught a
precision loss when lowering `x >= 9007199254740993` to a strict
comparison. Keep the bound as a bigint through subtraction. Both
operand forms now produce `x > 9007199254740992`.

The typed `foldedInto` address identifies the consuming instruction.
An adjacent comparison can be consumed at address zero. A separated
comparison stays visible. [Loop tests](../test/loop-recovery-test.ts)
now exercise the public synthesis path with real loop facts and the
operand mapper, including assertions on the resulting body and iterator.

This stage removed 47 explicit uses of `any` in source and 36 in tests.
The IR, condition recovery, loop recovery, loop synthesis and their
focused tests now pass the rule. Across `src/` and `test/*-test.ts`,
the respective counts fell from 736 and 744 at `e7de38e` to 604 and 692.

The combined build passed 32 focused type checks, 250 unit files,
runtime checks, 60 round trips (336 executions), 233 integration specs
and 11 native parity checks. All 83 sampled outputs matched `1d4c025`.
All 5,760 guard and 7,000 exit layouts passed. This stage added one net
production line and 137 test lines.

An additional check reused the string fixture across output languages.
The next C and Python invocations returned the old C# string. LANG-1d
tracks this case separately from the fresh C# runs in LANG-1c.

### LANG-1d · Clear stack facts before switching output languages

The [engine test](../test/decompiler-engine-test.ts) reproduced a C#
string in the next C output after a pointer edit. The stack decoder
only runs for C#, but every output language reads shared return and
statement fields. Clear the previous run's contributions before the
IR hook, which may install new facts of its own. Direct structuring
uses the same cleanup.

[CIL recovery](../src/analysis/CilStackRecovery.ts) keeps a weak set
of functions with outstanding annotations. This avoids scanning native
functions for stack facts. Membership only triggers cleanup. It never
suppresses a new analysis or holds an IR function alive.

All 144 pairs of invocations matched fresh functions across `cs`,
`csharp`, C and Python through the engine and direct structuring with
and without supplied loops. Only the C# runs read the string, once
per invocation.

The workspace and isolated builds matched byte for byte. All 32 focused
type checks, 250 unit files, runtime checks, 60 round trips (336
executions), 233 integration specs and 11 native parity checks passed.
All 83 sampled outputs matched `1d4c025`. This stage added 7 net
production lines and 30 test lines. Explicit `any` counts were unchanged.

### LIFT-1b.1 · Preserve all writes when a select cannot be folded

The [ternary tests](../test/ternary-synthesizer-test.ts) already checked
that a conditional store prevented a declaration. Running the same
instruction through [statement mapping](../src/structurer/InstructionMapper.ts)
then lost the store. A separate exclusion for conditional moves also
dropped unconditional effects before the select.

[The IR](../src/ir/IR.ts) now checks whether one destination accounts
for every write. Both statement and value recovery use that check.
Otherwise the mapper keeps the original effects in order, including
the branch containing each write. The tests cover extra stores, writes
to another register and repeated writes to the destination.

The two recursive checks in memory lifting and ternary recovery differed
on opaque producers. Share the conservative rule. A normal load can be
part of an expression, but proving that it can move still needs a
separate check. Keep opaque operations and device reads visible. The
flag-preservation scan shared the same check in LIFT-1b.2.

The Swift round trip caught a case the output samples missed.
`readPair` uses a floating-point select followed by an upper register
clear in the same instruction. Emitting both as raw assignments exposed
`zf` and lost the optional parameter. Recover the comparison on the
leading select in place, retain the clear and reject a fold of the whole
instruction. Neither the register name nor the ABI enters this rule.

This stage removed 25 net production lines and added 117 test lines.
One explicit `any` in source and 22 in tests were removed. Both affected
test files and memory lifting now pass the rule. The build, 40 focused
type checks and test files, 250 unit files, runtime checks, 60 round
trips (336 executions), 233 integration specs and 11 native parity
checks passed. All 83 sampled outputs matched `14a3ea8`.

### LIFT-1b.2 · Recover select values from typed operands

[The instruction adapter](../src/arch/Instructions.ts) now reads both
select forms produced by ESIL. An assignment can hold a conditional
value, or a conditional effect can hold the writes. A missing false
write keeps the old destination. The mapper and the argument and
initializer scans now use those values and prefer an existing source
predicate. Only the adapter needs to know where a spelling carries
the condition or which arithmetic forms need a lift.

The [structured decoder tests](../test/disassembly-parser-structured-test.ts)
cover a missing operation type, an always placeholder masking a real
condition and a fixed memory address. The [mapping tests](../test/instruction-mapper-cset-test.ts)
cover a wide integer, a load, comparison signedness and arithmetic
without a mnemonic. Map a load at its instruction. Defer moving it to
another site until VALUE-1 can prove its inputs survived. The flag scan
now uses the same value check as memory lifting.

Six tests now share [one typed fixture](../test/fixtures/instruction-mapper.ts).
It takes the actual register model and block information they exercise.
Production also had two paths for selecting a register profile. The
initializer path built an empty profile even with one in its context.
LIFT-1b.3 covers that case with two aliases from a custom profile.

This stage removed 43 net production lines and added 108 test lines.
Source `any` counts stayed flat. All 31 explicit uses in the affected
test files were removed. The build, 40 focused type checks and test
files, 250 unit files, runtime checks, 60 round trips (336 executions),
233 integration specs and 11 native parity checks passed. All 83
sampled outputs matched `14a3ea8`.

### LIFT-1b.3 · Use the function's register profile and signature

The [initializer regression](../test/ternary-synthesizer-test.ts)
failed on `bd9a3c1` because select recovery created its own default
profile. Both callers now pass the active profile to [one function](../src/structurer/ControlFlowSynthesizer.ts).
A same-width alias supplies the value. A partial write stops the scan.
Branch lookup and target lookup now use one condition recovery instance.

The [call-site tests](../test/callsite-analyzer-test.ts) used casts to
call two private methods. They now check the recovered arguments and
predicate through the public result, including a floating-point parameter
between integer arguments. The mapper uses `IRVariableFact` and narrows
storage by kind before reading stack offsets. Function parameters,
snapshots, basic blocks and call facts no longer need mirror fields on
the structurer. The machine function name still reaches call analysis
even when the source signature has a different display name.

This stage removed 76 net production lines and added 52 test lines.
Explicit `any` fell by 56 in source and four in tests. The build and
43 focused type checks and test files passed after the final change to
branch lookup. Full-suite verification is shared with LIFT-1c below.

### LIFT-1c · Keep one call result per analysis

The [call-site tests](../test/callsite-analyzer-test.ts) reproduce a
stale result on `3efde4e`. Analyze `puts(getenv("TERM"))`, mark the
producer as already represented by a source statement and run again.
The second pass skipped the producer but still read the previous
expression from a hidden instruction property. That could emit the
call twice.

[CallSiteAnalyzer](../src/analysis/CallSiteAnalyzer.ts) now creates a
fresh result map for each run. Its three consumers read the same call
expression from that map. The original map stays intact. A source
statement blocks forwarding both a direct result and a copied one.
Only standalone argument recovery needs to construct a call without
an earlier fact. Cached and displayed stub names now use the same
resolution path, preferring the known target address.

This stage removed 39 net production lines and added 71 test lines.
All 18 remaining explicit uses of `any` in call-site analysis were
removed. The test file's explicit `any` count stayed flat.

### Verification for LIFT-1b through LIFT-1c

Against `14a3ea8`, production shrank by 183 lines and tests grew by 348.
Deno's explicit `any` count fell from 604 to 529 in `src/` and from 692
to 635 in `test/*-test.ts`. The new shared fixture also passed that rule.
All 27 changed TypeScript files passed formatting and type checks.
The default Deno lint rules found no new diagnostics on those files.

The workspace build matched the isolated test build byte for byte.
All 43 focused files passed. The full run passed 250 unit files,
runtime checks, 60 round trips (336 rebuilt executions), 233 integration
specs across all groups and 11 native parity checks. All 83 sampled
outputs matched the starting commit, including `/bin/ls`.

### LIFT-1d.1 · Accept a target address without a name

The [thunk test](../test/thunk-test.ts) exposed an early return on an
empty name. It skipped a verified two-hop wrapper even though its address
was known. [Radare2Client](../src/r2/Radare2Client.ts) now follows that
target and can query an unnamed function directly by address.

Reuse `AnalyzedSignature` for the callable and its cache. Decode `return`
or `ret` at the boundary. Reject a malformed argument list as a whole,
since filtering a slot changes every later argument's position. Native
and Rust source types now share the same linked prototype check. Tests
use separate metadata contexts so that cached signatures stay local.

This added 35 net production lines and 66 test lines, removing 17 explicit
uses of `any` in production and nine in tests. All 51 focused files,
250 unit files, runtime checks, 60 round trips (336 executions), 233
integration specs and 11 native parity checks passed. All 83 sampled
outputs matched `32ebdb5`, including `/bin/ls`.

### LIFT-1d.2 · Look up parameters once per recovery

[CallArgRecovery](../src/structurer/CallArgRecovery.ts) used to ask
separately for zero arguments, fixed arity and parameter types. It also
dropped the address on a second lookup by display name. The new
[call-site tests](../test/callsite-analyzer-test.ts) caught that loss
and count lookups on hits, misses and a later analysis with new metadata.

Keep the fixed parameters in order, including slots of unknown type.
Stop at the first variadic marker. The length gives the fixed arity, and
an extra argument can no longer inherit the previous pointer type. An
empty list without a return type leaves recovery open. Pass the same
inputs to the register, push and store scans and reuse the types in the
snapshot. A local value is enough, with no new cache to invalidate.

This removed 112 net production lines and added 136 test lines. All 15
explicit uses of `any` in argument recovery and 15 in the affected tests
are gone. Across both LIFT-1d stages the counts fell from 529 to 497 in
`src/` and from 635 to 611 in `test/*-test.ts`. All 16 changed TypeScript
files passed formatting and type checks with no new lint diagnostics.

The workspace and isolated builds matched. All 51 focused files, 250
unit files, runtime checks, 60 round trips (336 executions), 233 integration
specs and 11 native parity checks passed. All 83 sampled outputs matched
`32ebdb5`, including `/bin/ls`.

### RECOVER-1a · Share direct zero tests of call results

The [checked-result tests](../test/checked-call-result-test.ts) used to
lose the same value after renaming the result register or using a RISC-V
`beqz`. [Instructions](../src/arch/Instructions.ts) now decodes the
comparison for both condition recovery and call recovery. A shared
check verifies the producer, fallthrough and tested register view.
Explicit call storage takes precedence over the profile. A narrow
integer test can prove a zero integer, but cannot prove a wider pointer.

The single-argument AST rewrite and the earlier pointer scan still have
different jobs. The former evaluates the producer once and introduces a
local. The latter preserves a register read while recovering other
arguments. Both now work with renamed registers and 32-bit and 64-bit
pointer fixtures. The tests reject conflicting storage, a second
predecessor, overlapping writes and inverted tests. A flag-setting
instruction between the call and the branch still needs RECOVER-1b.

CFabric rejected a union of enum members in a map type argument. Using
the existing `BinaryOperator` enum kept the emitted plugin identical.
The [native operations check](../test/scripts/cfabric-operations.ts) now
compares both RISC-V branch opcodes and their operators with Deno.

This added 61 net production lines and 148 test lines. Across LIFT-1d
and RECOVER-1a, production shrank by 16 lines and tests grew by 350.
All 22 changed TypeScript files passed formatting and type checks with
no new lint diagnostics. The 53 focused files, 250 unit files, runtime
checks, 60 round trips (336 executions), 233 integration specs and 11
native parity checks passed. The workspace and isolated builds matched.
All 83 sampled outputs matched `32ebdb5`, including `/bin/ls`.

### RECOVER-1b.1 · Compare the value that set the flags

The [flag tests](../test/flag-result-test.ts) caught a lost mask. Matching
names in the display operands could turn `(value & 1) == 0` into
`value == 0`. The [instruction adapter](../src/arch/Instructions.ts)
now reads the lifted comparison first. It simplifies a self-test only
when both reads identify the same register view.

Both call recovery paths now check the end of one basic block. The test
can be part of the branch or a separate flag-only comparison between
the call and the branch. A write to the result, another flag producer or
a gap stops the match. The fallthrough can appear after a conditional
jump or inside an inverted `if`. Check the branch address and the
consumer in that arm before using the value.

In the §4 example, the real pipeline already follows the move. It leaves
`sink(rax)` inside the guard. RECOVER-1b.2 must verify that argument,
since a rule restricted to an empty argument list misses the case.

This added 65 net production lines and 82 test lines. All six TypeScript
files passed lint with no explicit `any`. The workspace and isolated builds
matched. All 53 focused files, 250 unit files, runtime checks, 60 round
trips (336 executions), 233 integration specs and 11 native parity checks
passed. All 83 sampled outputs matched `b345767`, including `/bin/ls`.

### RECOVER-1b.2 · Follow a full register copy to the first argument

The [pipeline test](../test/checked-call-result-test.ts) includes the
lifted PC write for the x86-64 branch in §4. The guarded call now passes
the local holding `source()` to `sink`. The producer runs once whether
argument recovery keeps the move in the AST or folds it into the call.

Follow the tested register in place or through one full copy on the
unique fallthrough to the next call. Reject overlapping writes, partial
copies, mixed effects on the move and conflicting storage. Consult the
profile only when the AST has no slot list and the first argument is
already a register read. An explicit empty list stays authoritative.
Keep constants, unrelated arguments and later parameters intact.

This added 53 net production lines and 162 test lines. All six TypeScript
files in RECOVER-1b passed type checks and lint with no explicit `any`.
The 54 focused files, 250 unit files, runtime checks, 60 round trips
(336 executions), 233 integration specs and 11 native parity checks passed.
The workspace and isolated builds matched. All 83 sampled outputs
matched `b345767`, including `/bin/ls`.

### RECOVER-1c · Keep live results across a guarded cleanup

The [void-return tests](../test/void-return-test.ts) exposed two ways to
lose a second result. The epilogue may write it, or a call may preserve
an earlier write. [ArchModel](../src/arch/ArchUtils.ts) supplies the
overlapping views of the ABI result slots and the floating result.
Profiles without F0 keep the conservative floating-register fallback.
The reverse walk now checks effects on the return instruction too.

[VoidReturn](../src/semantics/VoidReturn.ts) shares the adjacent zero
test with call recovery. A load can supply a cleanup argument only when
the result, tested register, load, argument slot and prototype location
agree at pointer width. The nonzero edge must lead directly to one
cleanup call and rejoin the zero edge. The reverse walk still requires a
known void prototype. A second exit, a gap before cleanup or a competing
predecessor defeats that proof. A renamed 32-bit profile exercises the
same rule as the original 64-bit fixture.

The local prototype fields describe only what this pass reads. Fold
them into the shared type when TYPES-1e covers `getFunctionType`.

This added 47 net production lines and 96 test lines. All nine TypeScript
files in RECOVER-1b and RECOVER-1c passed formatting, type checks and lint
with no explicit `any`. The 54 focused files, 250 unit files, runtime
checks, 60 round trips (336 executions), 233 integration specs and 11
native parity checks passed. The workspace and isolated builds matched.
All 83 sampled outputs matched `b345767`, including `/bin/ls`.

### RECOVER-2a · Verify a tail call to calloc

The [client](../src/r2/Radare2Client.ts) used byte counts divided by
four to choose a body. For a symbol without analysis it looked for
`ret`, so a tail jump could never prove the end of the wrapper.
[AllocationWrapper](../src/analysis/AllocationWrapper.ts) now reads at
most ten operations. They must be contiguous. The terminal instruction
must end at the declared boundary when the function size is known.

The [tests](../test/allocation-wrapper-test.ts) exercise both query paths
and check that explicit prototypes win. A size copy must preserve the
whole pointer-width value. A write of one to a narrower register can
define the count if the ABI slot is fully defined by that write.
On x86-64, `mov edi, 1` qualifies and `mov esi, edi` loses size bits.
The wrapper and allocator may have different input locations but must
agree on result storage. An explicit empty argument list stays empty.
Both successful and failed probes use the existing function summary cache.

The move check prefers a complete single ESIL assignment. Without ESIL,
the instruction adapter accepts a plain, unshifted move. Fresh ARM64 and
x86-64 `aoj` and `drpj` samples both passed with an imported target supplied
by the test. The three x86-64 instructions occupied 3, 5 and 2 bytes.

This added 99 net production lines and 166 test lines. All 55 focused
files, 250 unit files, runtime checks, 60 round trips (336 executions),
233 integration specs and 11 native parity checks passed. The two builds
matched. All 83 sampled outputs matched `a2aacc0`, including `/bin/ls`.
No new lint diagnostics or explicit `any` appeared.

### ARM32 · Check materialized effective addresses

The RECOVER-2b run exposed an outdated assertion on a clean copy of
`28ff3eb`. The ESIL parser now computes a temporary for an address
that cannot fit a base and one scaled index. The [ARM32 test](../test/arm32-semantics-test.ts)
expected an unknown effect for all three examples.

Check the arithmetic, 32-bit wraparound and the load that consumes the
temporary. This catches a lost third term, a reversed subtraction or
an incorrect scale. Invalid register lists still require unknown effects.
The test uses the typed client interface and narrows the borrow expression,
removing two explicit uses of `any`. This adds 34 net test lines and
changes no production code. The revised test passed on `28ff3eb` and
`5cd6447`, independently of the wrapper changes.

### RECOVER-2b · Prove size forwarding through a stack slot

The [recognizer](../src/analysis/AllocationWrapper.ts) now checks the
import, ABI slots and result once for both paths. A pair store can write
two words in one instruction. A pair load may restore them in reverse
order. Match each saved register to the bytes from which it is restored.
The size must travel through its own pointer-width slot inside the frame.
Check the frame pointer setup, balanced stack adjustments and all writes
on the return path. Extra writes invalidate the match.

Use the lifted effects when available. For input without ESIL, the
[instruction adapter](../src/arch/Instructions.ts) handles plain moves,
constant adjustments and fixed loads and stores. The parser preserves
the display operands. Indexed addresses and writeback cannot pass for
fixed slots. The profileless link-register fallback recognizes `x30`.
An explicit register profile retains its own roles.

The [tests](../test/allocation-wrapper-test.ts) include a renamed 32-bit
frame with two-byte instructions and the original ARM64 text fixtures.
Fresh ARM64 decoder output passed with ESIL and with only the decoded
operands. The proof still covers a straight-line body of at most ten
instructions, one imported allocator and a single size argument. The
stack path requires a frame pointer and a saved link register.

This added 131 net production lines and 97 test lines. Most of the
extra code verifies the effects of the call and return or decodes the
older input without ESIL. Reuse these checks before adding other wrapper
patterns. All seven files passed type checks and lint with no explicit
`any`. A full run on `798d8db` with these changes passed 253 unit files,
233 integration specs, runtime checks, 60 round trips (336 executions),
11 native parity checks and CFabric plugin dispatch and reload.
All 83 sampled outputs matched `a2aacc0`, including `/bin/ls`.
After `9831ee7` landed, the nine focused tests for wrapper recovery,
register roles, operand decoding, ESIL, ARM32 and AMD microcode passed
together.

### RECOVER-3 · Prove a temporary stack transfer from its effects

In C recompile mode, x86-64 bytes `6a2a58c3` produced `return esil_value_2_0;`.
The old statement override emitted the assignment to the destination,
but the return scan still read the suppressed load temporary.
[CRecompilePass](../src/analysis/CRecompilePass.ts) now substitutes a
single typed assignment while structuring. The existing `finally` restores
both instructions and their original effect lists for the next render.

Require adjacent instructions in one block. For a slot of N bytes, a store
at SP−N before the decrement and a store at SP afterwards address the same
bytes. Verify the decrement, the load at the new SP and the matching
increment. Accept a direct load or a copy from the exact lifter temporary.
Use the function's stack role and register overlap facts. Keep the low N
bytes of the integer without rounding wide literals. Extra effects,
conditional or incomplete lifts and alternate address calculations fail
the match. This assumes ordered, unconditional effects. Revisit it when
packet execution and thread participation are available from the lifter.

A second example, `6a2a58488b4424f8c3`, reads the released slot again.
Rejecting the fold alone still let frame cleanup discard the store. Share
the set of retained stack effects with argument recovery and the prologue
filter so both pointer updates survive too. The check covers explicit
SP-relative reads in the same block until a call, another SP write or a
complete overwrite. It assumes ordinary stack lifetimes beyond that point.
It does not prove liveness through escaped pointers or successor blocks.

The [tests](../test/c-recompile-test.ts) exercise renamed registers, two-,
four- and eight-byte slots, signed truncation, repeated rendering and
rejected matches. Eight generated C functions from 32- and 64-bit x86
inputs compiled and returned the expected values. The default `/bin/ls`
output matched `673ba58` byte for byte. The change adds 138 net production
lines and 220 test lines. It introduces no explicit `any`. The 27 existing
source occurrences in the touched files are tracked under TYPES-1f.

`make test` passed the runtime checks and 60 round trips (336 executions).
The main integration run passed 228 specs and skipped five Hermes cases.
After the frame cleanup change, all 257 unit files, 65 focused integration
specs including those five with local HBC plugins, 28 C round trips
(168 executions), 11 native parity checks and CFabric plugin dispatch
and reload passed. Both changed test files passed type checking.

### PACKET-1 · Validate execution packets at the decoder boundary

The radare2 packet contract in `doc/vliw.md` at `29ab71228e` and r2dq
commits `997f963`, `304d1c5` and `a766320` established version 1 records,
transfer preparation and cycle ranges. The [packet checks](../src/analysis/InstructionPacket.ts)
now require the full encoding. Enrichment from either transport requires
the same address, length and bytes. Use parent ranges to exclude interior
targets. A decoder's maximum packet size does not constrain generic CFG
recovery. Ignore the first slot's mnemonic when classifying control flow.

An unsupported ESIL operation after a valid write exposed a mismatch.
The lifter discarded the partial write but entry analysis lost the input
registers. Both paths now respect parse completeness. On failure, use
declared slot reads, excluding explicit forwarding, and claim no writes.

The [tests](../test/packet-test.ts) include both transports, malformed
input and a synthetic 40-byte group. The fixture no longer needs explicit
`any`. Eight focused unit files and the build passed. Live KVX
`010000ea0000046a0000d00f` returned the incoming second argument.
`c00000880100006a0000d00f0000d00f` tested the first and returned the
second on both edges. Conflicting writes stayed opaque. The KV3 ELF
decoder reported sizes 8, 28 and 32 at 0x4dc, 0x510 and 0xf60.

### SIMT-1 · Read a per-thread branch condition

The [SIMT adapter](../src/semantics/Simt.ts) reads execution and target
predicates from matching `opex.simt` rows. The SM110 graph supplied the
edges and bytes while `aoj` supplied the predicates. Require an exact
direct target, fallthrough at instruction end and one-bit profile
registers. Combine the two tests with logical AND and handle polarity
before combining. Respect a decoder-classified no-op. Unknown predicates
stay unknown even after a comparison. The scheduling payload is retained
without assigning execution semantics to its bits.

On the backward branch at 0x50 in radare2's `test/db/anal/sass`, the loop
now tests `p0`. Changing the predicate fields exercised `!p0` and
`!p0 && p1` in live output. The preceding unlifted predicate write now
remains visible as a barrier. This is a per-thread condition only. The
predicate producer and warp behavior remain unmodeled. The [tests](../test/simt-test.ts)
cover graph enrichment, missing or stale facts and malformed predicates.
Both packet and SIMT fixtures type-checked and seven focused unit files
passed. No new explicit `any` was needed.

### PACKET-2 · Recover inputs before a packet transfer

A KVX return packet copied `r1` to `r0` and produced `return r1;` with
no arguments. An unused first ABI slot had hidden the second. For a
missing register signature, keep the prefix through the last incoming
read. Go and Xtensa share the same prefix calculation. An exact signature
wins. Classify calls from the parent operation type even when lifting
fails. A call consumes values prepared in the packet and clobbers the
caller registers according to the existing convention.

The [packet tests](../test/packet-test.ts) verify that the snapshot at
the shared address includes the copy and that optimized C uses `arg2` for
the call and return. Live KVX checks compiled and executed the swap,
return (`0000d08f0100006a`) and branch
(`c00000880100006a0000d00f0200006a0000d00f`) with both settings of
`anal.delay`. The branch tests the incoming first argument and returns
the second for zero or the third otherwise.

Keep using ESIL stack operations and `NUM` for input snapshots. Add a
native packet operation in radare2 only when a concrete packet needs
deferred writes or explicit producer-to-consumer forwarding that this
encoding cannot express reliably. Check the result against single-step
traces before lowering it here. Latency can affect later packets and
requires separate evidence of when a result becomes visible. Leave cycle
ranges descriptive until then.

### PACKET-2a · Identify the source of a purity hint

The KVX branch with a parallel store has `attrs: "PKE"` in `afij`. The
same conflict occurs in scalar code. Label unverified purity as an r2
hint in the shared [attribute notes](../src/codegen/FunctionAttributes.ts).
Retain the raw flag in structured output. Only the existing effect proof
can authorize a compiler attribute or removal of an unused call.

The [renderer test](../test/function-attribute-codegen-test.ts) uses typed
parameters and a real client with an isolated context. The runtime test
now uses `-NN` so an installed plugin cannot claim `pdq` before the test
bundle. All 13 attribute checks passed.

### PACKET-2b · Preserve work at a branch address

The KVX branch, two copies and a store share an address. The IR already
distinguishes preparation `[pc, pc)` from the transfer `[pc, next)`.
The [loop synthesizer](../src/structurer/LoopSynthesizer.ts) compared
only the start, producing an empty loop with an undefined condition.
Compare the transfer range and let preparation ending at the test run
before it. This covers both a header test and a backward branch.

The [ternary synthesizer](../src/structurer/TernarySynthesizer.ts)
also consumed a store when replacing a branch with a conditional value.
Its caller removes entire addresses. Decline the fold if an address
would remove adjacent instructions together. The
[regression](../test/ternary-synthesizer-test.ts) covers both creation
and updating of declarations. Neither fix needs a target check.

The [address tests](../test/scripts/check-address-semantics.ts) load the
workspace bundle with `-NN`. Three live KVX cases passed 576 checks with
UBSan at `-O0`, `-O2` and `-O3`. Both loop variants emit one store in the
body. They write the original location on entry and a different location
on the second iteration only when the incoming predicate selects it.

Across these stages, 259 unit files, 233 integration cases with Hermes
enabled and 60 round trips (336 rebuilt program runs) passed. The CFabric
plugin and parity checks passed. Native and JS output matched for both
loops, the swap and the return. The 777 lines of `/bin/ls` output matched
the baseline at `a766320`.

### SIMT-2a · Preserve the old register on a disabled write

The SM110 decoder prints the same immediate move for all predicates and
supplies no ESIL for it. The [adapter](../src/semantics/Simt.ts) checks
the full-width form from the ptxas sample in radare2's `test/db/anal/sass`.
Require the encoded guard to agree with `opex.simt.predicate`. Reuse the
branch predicate reader and the existing conditional effect with an empty
false arm. Hide the operand pair from consumers that would assume an
unconditional assignment. Reject partial writes and other move forms.

At radare2 `29ab71228e`, the PTX profile places both `pc` and `r0` at
offset zero. A write of 7 to `r0` became a jump to 7. Keep a destination
that aliases the PC opaque until the profile supplies separate storage.
The [tests](../test/simt-test.ts) include this conflict.

The JS bundle and CFabric plugin produced identical C for writes of 7
and then 11 to `r5` under `p0` or `!p0`. A host harness supplied the
predicate, invoked only participating threads and sampled `r5` at the
opaque EXIT. All 6,144 lane checks passed across all four-bit active and
predicate masks at `-O0`, `-O2` and `-O3` with UBSan. This verifies the
per-thread write. Predicate production, EXIT and warp scheduling remain
unmodeled.

### SIMT-2b · Guard an unknown memory effect

The decoder identifies per-thread LDG, LDC, STG and STL operations.
The [adapter](../src/semantics/Simt.ts) checks their operation class,
space and predicate. A disabled operation has no effect. Otherwise
`IRInstruction.markUnimplemented` keeps the same diagnostic and state
barrier as an ordinary unsupported instruction, inside the guard when
one exists. Contradictory metadata and writes to uniform registers keep
the unconditional barrier. This avoids inferring lane behavior for LDCU.

For `stg.e desc[ur36][r2.64], r5`, the descriptor and address register
alone cannot prove the access width or effective address. The
[runtime test](../test/scripts/check-address-semantics.ts) records how
many times the opaque store executes and samples `r5` there. It supplies
the active mask and independently varies the write and access predicates
over four lanes. Both polarities passed 98,304 lane checks in total at
`-O0`, `-O2` and `-O3` with UBSan. Native and JS output matched.
The test exercises participation only. Actual GPU addressing, faults and
synchronization need independent evidence.

Verification for SIMT-2a and SIMT-2b passed across 259 unit files, 233
integration cases with Hermes enabled, 60 round trips (336 rebuilt program
runs) and the runtime suites. CFabric plugin and parity checks passed.
Decompiling `/bin/ls` produced identical output to `ae289a0`.

### PACKET-2c · Preserve the first exit before a countdown

The KVX countdown stores the old counter and advances its pointer in the
same packet as the decrement and back edge. An earlier exit can bypass
all four operations. Folding that exit into the bottom test ran the body
once on the disabled path. Decide whether the latch permits a pre-test
before combining any other guards. Consume only branches represented in
the final condition and match their full ranges.

A second example combined a branch with the previous test before its
saved predicate existed. Leave a test with same-address preparation in
place. The existing multi-effect check already prevents extracting a
counter update from a packet with other effects. No slot handling is
needed in the [loop structurer](../src/structurer/LoopSynthesizer.ts).

The [address suite](../test/scripts/check-address-semantics.ts) checks
the entire output buffer, the untouched sentinel and the returned count.
The two countdowns and the conditional copy passed 576 cases across
`-O0`, `-O2` and `-O3` with UBSan. A variant returning the copied register
exposed a separate propagation issue tracked in FLOW-3.

### FLOW-3 · Keep conditional parameter copies local to the loop

The loop in `packet_copy_result` can return its input without ever
executing the copy. [AstFixup](../src/structurer/AstFixup.ts) replaced
the result with the copied parameter on every path. The rebuilt function
failed on input zero.

Collect the overlapping register views written by the body and iterator
once. Invalidate those copies before the repeated test and again at the
exit, where a break may have skipped the write. An initializer runs once
and its unaffected copies survive. Branches now reuse the same write
collection for sibling and join handling. Use the existing typed
`variableWrite` query for both assignments and declarations.

[Unit cases](../test/ast-fixup-test.ts) cover both kinds of skipped writes
and a break in a post-test loop. The rebuilt KVX case passed 192 checks
with UBSan. Both plugin paths returned the updated register. The 777
lines recovered from `/bin/ls` matched `8d3e59e`.

### PACKET-2d · Separate packet fallthrough from an alternative entry

In the KVX input `0200006ac00080880100012680ff7f88c0ff00610000d00f`,
`agfj` listed a packet covering [12, 20) followed by its last word at 16.
It also supplied a distinct block at 16 targeted by an earlier branch.
The extra operation in the first block hid its conditional terminator.

[Normalize](../src/analysis/CFGNormalizer.ts) sequential operations before
reading branch metadata. Use the same packet range check that prevents
fetching synthetic interior targets. Keep explicit entries independent.
That choice preserves the graph without assuming every machine permits
entry at a slot boundary.

[Tests](../test/packet-test.ts) cover both edges, the original input,
opaque packets and the first instruction after the group. The two
plugins agreed on the live graph. Its recovered C passed 192 UBSan checks
against the graph's two paths. Hardware legality of the alternative
entry remains a decoder question.

### ABI-6 · Require evidence for scalar result storage

The [architecture model](../src/arch/ArchUtils.ts) used to pick `x0`
when a profile was missing and accept five names as possible scalar
results. This let an unrelated read consume a call and could hide an
explicit callee convention naming `eax`. Use the resolved result roles
for names, aliases and membership. A call can still supply its own
storage. The conservative floating-point veto on void inference remains
separate.

The [nested calls](../test/prologue-filter-test.ts) now use the same
profile as the other scalar call tests. The branch test supplies call
storage and the cleanup test supplies its function convention. Check both
missing profiles and profiles without result roles.

Removing the guessed set exposed the opposite risk in
[dead-code elimination](../src/passes/DeadCodeElimPass.ts). When a native
return has no explicit operand or known result location, any definition
could provide the result. Leave the function intact in that case. The
[test](../test/dead-code-elim-test.ts) checks that specifying the result
keeps its producer and allows an unrelated `x0` write to disappear.

The final build passed 259 unit files, 233 integration cases with no
skips, 60 round trips (336 rebuilt program runs) and the runtime suites.
CFabric plugin and parity checks passed. Both KVX probes agreed across
plugins and `/bin/ls` output was unchanged from `8d3e59e`.

### ABI-7a · Choose the variadic tail once

The same ARM64 setup can contain a valid fourth register argument and
an unrelated stack store. The CoreFoundation path used the first
register's spelling to replace one with the other. It also kept stale
registers when a stack ABI had no recoverable spill.

Use the callee summary first, including an explicit false. For known
variadic calls without placement metadata, consult the binary ABI in
[Radare2Client](../src/r2/Radare2Client.ts). Missing platform evidence
stays unknown. Limit both scans to fixed arguments only when justified.
One path now appends contiguous spills and records their producers for
CoreFoundation and ordinary stack varargs. Keep Objective-C dispatch
separate. A format string cannot override a known register convention.

The [callsite tests](../test/callsite-analyzer-test.ts) exercise both
override directions, unknown placement and a missing spill. The iOS
BatteryLife fixture retained its fourth `CFStringAppendFormat` argument.

### ABI-7b · Verify the stores feeding a counted call

The caller already has typed stores. A check for `str` or `stp` missed
operand-only stores and admitted unrelated writes. Require the previous
store to contribute to the contiguous outgoing slots. Reuse ordinary
spill recovery, including alias and block checks, and require a stack
ABI before inspecting the callee. The ARM64 recognizer still proves the
reduction and now checks its stride against the caller's slot width.

The [test](../test/counted-varargs-test.ts) uses a renamed argument
register, stores without mnemonics, an unrelated trailing store, a
mismatched count and conflicting or missing ABI facts. Both plugins
recovered the three arguments of `sum` in the Darwin fixture. With a
reference variadic sum, the recovered caller matched the original for
64 argument counts at each of `-O0`, `-O2` and `-O3` under UBSan.

### ABI-7c · Locate the format before using stack arguments

The old fallback could take a stack store as the second argument of
`fprintf` when only the stream was available. It also missed a valid
spill when both fixed arguments were present. Resolve the format
position once in [Printf](../src/semantics/Printf.ts). The ellipsis
starts one slot later. The same index serves the snapshot, scan and
register completion paths.

The [callsite tests](../test/callsite-analyzer-test.ts) cover both
`fprintf` paths and a register ABI supplied by the binary alone. The
older single-format-argument heuristic remains for missing placement
metadata. ABI-8 tracks mixed and overflow arguments on register ABIs.

The final build passed 259 unit files, 233 integration cases with no
skips, 60 round trips (336 rebuilt program runs) and the runtime suites.
CFabric plugin and parity checks passed. All 777 lines of `/bin/ls`
output matched `600fea4`.

### ABI-8a · Parse format arguments once per consumer

The call scanner counted the first letter in a conversion. It missed
width and precision arguments and treated a scanf destination for
`%lf` as a floating value. [Printf](../src/semantics/Printf.ts) now
classifies slots for both recovery and C casts. Suppressed scanf
conversions consume nothing. Unsupported positional or incomplete
directives discard the entire sequence. A long double requires separate
ABI evidence.

The build and focused format and callsite tests passed. A Clang SysV
probe of `printf("%f %d", 1.5, getcount())` exposed a second issue. A
general-purpose argument already recovered in the scan can belong after
a floating argument. Appending registers to the end cannot repair this.

### ABI-8b · Interleave register banks by argument position

The local `afcrj` output only describes integer arguments. Read the
independent SysV floating sequence from the cached `tcck` database.
Win64 shares four positions and reserves 32 bytes before stack arguments.
Keep that mapping in the [convention reader](../src/r2/ConventionDatabase.ts).
An explicit call with missing placement cannot inherit a different ABI.

Reorder previously recovered integer expressions alongside floating
registers. This preserves a prior call result in a later position.
The [callsite tests](../test/callsite-analyzer-test.ts) use renamed banks.
The [convention tests](../test/function-convention-test.ts) check a Win64
callee under a SysV caller and an unknown convention. Both passed along
with the build and format tests. Clang object files exposed two remaining
cases, a fifth Win64 argument and a double printed as its integer bits.

### ABI-8c · Recover only the required outgoing stores

Walk the format in argument order. A full register bank can spill while
another still has room. Start at the callee's stack offset and stop at
the first missing store. Keep the existing overlap and control flow
checks. Leave the initial recovery intact for unsupported long doubles.

Clang stored the last `%d` of `printf("%*.*f %% %d", w, p, v, 7)` in
four bytes at offset 32 on Win64. Accept a shorter write only when the
format requires a promoted int and the convention supplies its width.
The stride stays eight bytes. The [callsite tests](../test/callsite-analyzer-test.ts)
cover missing stores, home space, extra writes and independent banks.
Both Clang targets now recover the 7 and evaluate a previous call once.
The build and focused tests passed.

### ABI-8d · Use a number for the decoded double

A bit pattern with a trailing comment still passes an integer to the C
ellipsis. Carry the candidate double as a number alongside the original
bits. A floating operation or a direct output conversion can select that
value. Other consumers retain the bits. The [format tests](../test/printf-codegen-test.ts)
check the same value at two different types, indirect calls and both cast
settings. The IR tests now assert numbers and verify the raw bits.

With casts enabled, the recovered SysV and Win64 calls to
`printf("%f %d", 1.5, getcount())` rebuilt on the host with UBSan at
`-O0`, `-O2` and `-O3`. Output, return value and the single evaluation
of `getcount` matched the source. All 259 unit files and CFabric plugin
and parity checks passed. The 777 lines of `/bin/ls` output matched the
pre-series build. A second probe exposed a zero passed as an integer and
a read-only double rejected by the short-decimal display heuristic.

### ABI-8e · Share immutable floating loads

The [scalar loader](../src/semantics/ScalarFloat.ts) now accepts a width
and an optional map of known bases. Reuse it for absolute addresses and
base-relative loads. Require immutable bytes and known byte order before
substituting a constant. Keep the short-decimal filter for speculative
register annotations only. Emit zero as a floating literal when the
conversion requires a double, including when a register was cleared.

The [load tests](../test/arm64-float-values-test.ts) check both byte
orders, exact bits, missing facts and mismatched widths. The precision
probe used `%a %.17g %a` with zero, π and −0.5. Both targets reproduced
the original output and return value in host UBSan builds at all three
optimization levels. JS and CFabric matched for all eight probe functions
across the two targets. The build, unit suite, CFabric checks and
`/bin/ls` comparison passed.

### TYPES-1g · Type the ABI test inputs

Share the existing [test client](../test/harness/client.ts) across
callsite and convention tests. A real client queries the register
profile for fixed registers and the syscall number too. Supply those
two unrelated facts in the one-read fixture. Keep a plain typed host
when an optional method must be absent. For example, providing
`getFunctionAt` bypasses the function-list selection path.

The changed tests pass type checking and contain no explicit `any`
(previously 18). Four double assertions in the convention fixture are
also gone. Across the production files touched by ABI-8 the explicit
`any` count fell from 105 to 93. The series adds 176 net production
lines and 285 net test lines. Most new behavior is format parsing and
placement across mixed register and stack arguments.

### Verification for ABI-8 and TYPES-1g

`make test` passed 259 unit files, 233 integration cases with no skips,
60 round trips with 336 program runs and all runtime checks. Reran all
259 unit files after typing the fixtures. The rebuilt SysV wrapper
`mixed(int i, double f)` printed `i, f, i + 1, f + 1.0` in order for
600 inputs at each of three optimization levels. The output and total
return count matched the source.

### ABI-9 · Entry evidence from the compiler probes

With the original analysis, `afsj` reported two integer parameters for
`dynamic(int w, int p, double v)`. After setting the complete prototype
with `afs`, it assigned `v` to `rdx` on SysV and `r8` on Win64. The
instructions use `xmm0` and `xmm2` respectively. The x86 profile has
no numbered floating roles here. Its vector and low scalar views have
the same offset but different banks and widths.

Check the source of each location before passing it to
[parameter lookup](../src/analysis/FunctionParameterStorage.ts).
Keep an explicitly assigned custom location authoritative. A default
positional location from a parsed prototype needs separate evidence.

### ABI-9a · Classify register storage at the profile boundary

Use the reported bank, then floating roles when the bank is absent.
A vector can hold a scalar without being interchangeable with its low
view. The [profile tests](../test/arch-model-test.ts) include renamed
banks at the same offset and a misleading integer name. The build,
profile, convention, ARM scalar and multiple-effect tests passed.

### ABI-9b · Bind a forwarded double at its first typed use

Copy propagation exposes the incoming register in straight-line format
wrappers. Use the existing parameter renaming step. A declared double can
replace its default positional location. Preserve other explicit locations
and declared arity. Skip extra calls, barriers, overwrites and gaps.
When independent banks leave source order ambiguous, keep the known
integer prefix and append the first proven floating input. This gives
an ABI-compatible order for this case. It cannot prove the source order.

The [parameter tests](../test/function-parameter-storage-test.ts) cover
both layouts, a custom location, a clobber and a fixed prototype. The
SysV and Win64 probes now use the parameter with and without a prototype.
Rebuilt mixed and forwarding wrappers matched 400 calls per target at
each of three optimization levels under UBSan. The build, convention,
callsite and parameter tests passed.

### STORAGE-2f and STORAGE-2g · One stack name per address

Use the lifted variable list even when empty. Normalize memory widths
to bits independently of the address used for a local name. Ternary
recovery already indexed each candidate store. Remove the second slot
scan, unused string search, printed keys and redundant fact wrapper.
The typed variable API also exposed a missing register check in Swift.
The build, stack, function facts, ternary and callsite tests passed.

### STORAGE-2h · Keep address identity independent of rendering

Share fixed base and offset identities with stack naming. Type flow uses
the profile frame role and byte offsets. Reject mismatched load widths
and invalidate facts on overlapping stores. The build, flow and
[type tests](../test/type-propagator-test.ts) passed, including a frame
with a renamed base, commuted addition and a throwing printer.

### VALUE-2a · Sample only a proven stack literal

One instruction adapter now checks both the store and the reload.
Abbreviated lifts can supply the sampled value while retaining their
stack effects. Only a balanced pair can be removed. The build, C
recompile and syscall tests passed, including conflicting immediates,
reload destinations, displacements, widths and different blocks.

### VALUE-1 and VALUE-2b · One nearest-definition query

Callsite, JNI, stored-argument and expression consumers now use
[registerDefinitionBefore](../src/analysis/RegisterInputs.ts). Distinguish
reaching entry from a blocked read. Inspect all effects in reverse order
and stop at partial overlaps. Only JNI requests contiguous fallthrough.
A caller can allow verified preserved values or stop at a stack change.
The build, direct query tests and the four consumer checks passed.

### VALUE-2c · Sample the byte at the SwiftUI store

Swift state recovery now uses the shared register definition at the store.
A later overwrite no longer changes the recovered Bool. Require eight bits
and stop at unrelated calls. The password check binary has a concrete type
lookup between the store and setter, and reuses a preserved input at a
second setter. The focused state test, build and password check pass.
This also removes the last explicit `any` in Structurer.

### TYPES-1f · Typed return recovery

Return folding now rewrites expression children and shares the branch target
collector with the rest of the AST. Indirect branch targets also protect
shared returns and memory updates. Synthetic return evidence stays on the
return. Both Structurer and PrologueEpilogueFilter have zero explicit
`any` uses. The build and six return, join and prologue tests pass.

### AST-1 · One clone contract

The two remaining users of Clone.ts now use HighLevelAST.cloneAst. Copy
mutable child arrays, records and nodes once per clone. Preserve aliases
inside that copy and share ranges, type descriptors, integer and address
facts, maps and sets as read-only metadata. Clone mutation, VFP, strided
memory, call inlining and Kotlin tests pass with the build.

### AST-2 · Preserve switch guards in structured output

The JSON and S-expression encoder consumes traversal child fields and
selects public attributes separately. Both expose `whereCondition` and
`exhaustive` when present. Optional catch bodies and composite values
remain nested in their records. Both formats decode to the same document
in structured-codegen. Traversal tests and the build pass.

### TYPES-1c · Retain source spellings on typed nodes

A JVM boolean can have integer storage. The typed `javaType` field
survives cloning, Dalvik lowering and Kotlin recovery. Keep the exposed
CIL allocation or result spelling on CallExpr for hooks. InstructionMapper
and JvmCodeGenerator now have zero explicit `any` uses. JVM, Dalvik,
Kotlin rendering and nullability, C# and the build pass.

### TYPES-1e · Validate stored signatures once

Use AnalyzedSignature in both named and full prototype caches. Leave
unparsed host JSON unknown. Reject malformed argument lists and preserve
`loc`, `cc`, return storage, source type and inferred origin. M68k checks
register locations before consuming them. The build, stored declarations,
metadata invalidation, M68k, native, Rust and call mapping tests pass.

### TYPES-1d · Validate operators at the AST boundary

IR stays open to extension operators. Dereference maps to memory even
without a width. Unrecognized operations become explicit unknown values
with address, spelling and inputs. Known operators use the AST enums.
ExprMapper now uses the typed client for flags, pointers and DEX strings
and has no explicit `any`. Operator, global address, M68k and Dalvik
tests pass with the build.

### VALUE-2d · Keep data definitions through a lifted guard

Compared the JNI_OnLoad fixture at c6e94b2 and 02720b8. The shared
definition query lost FindClass by treating the taken edge's program
counter write as a possible data write. Permit only PC writes on an
explicitly verified fallthrough. A data write or gap still stops the
query. Both focused JNI tests, register-definition and the real jni-onload
fixture pass. This was the sole failing integration case out of 233.

### LANG-2a · Swift equality witnesses

SwiftABI owns the witness, register and alias rules, including naming
folded targets. A single PC assignment to the first hop proves the
transfer without testing for the spelling of an ARM branch. Extra data
writes and disagreeing targets fail the proof. The build, thunk and Swift
equality tests pass. Inspection found the general resolver still trusts
a direct target in the presence of contradictory lifted effects.

### LANG-2b · Check final transfers in the shared thunk resolver

Validate the final lifted effects as well as setup. A direct jump target
cannot override a conflicting destination, store, clobber or unlifted
effect. Keep the existing direct-edge fallback for hosts with no ESIL.
Swift witnesses require positive proof and use the same PC-write check.
Both thunk suites and the build pass.

### CONFIG-1a · Capture analysis options before the first host read

Selected and inlined functions use one frozen options record, including
an immutable pass list. The structurer shares those values with call and
instruction recovery. Host exceptions, hardware and Dart selection follow
the invocation. A hook changes analysis options in the first function
of a pair. The pair retains its snapshots and a later invocation picks
up the changes. Seven focused tests and the build pass.

### CONFIG-1b · Keep rendering consistent with analysis

Renderer factories receive the invocation's recompilation, humanization,
cast, preamble and Dart constant choices. Direct generator APIs retain
their existing defaults and an explicit stream option still wins.
A hook changes recompilation mid-selection. Only the next invocation
switches modes. The build, selection, renderer, casts, Dart and C
recompilation tests pass. The analysis changes passed all 263 unit files.

### LANG-2c · Prepare Kotlin slots and idioms before rendering

Reuse the existing prepareFunction hook. The engine already invokes it
before final jump cleanup and beforeRender. Kotlin semantics now owns
descriptor lookup interpretation, receiver and wide parameter slots and
idiom recovery. Direct generators keep their lazy entry point. A new
standalone preparation test, repeated rendering, Kotlin semantics, JVM
rendering and the build pass.

### LANG-2d · Separate Swift recovery from engine scheduling

SwiftRecovery captures original IR evidence before structuring, recovers
collections before the AST hook, then applies source layouts and control
flow after typing. Swift owns the result-register and continuation rules.
The engine keeps the same hook and diagnostic order. Removed three return
type casts. Eleven focused tests, the build and all 14 Swift integrations
pass.

### LANG-2e · Keep observable runtime arguments

Swift and Objective-C cleanup runs after call and return recovery.
The frame filter no longer classifies language runtimes. Receiver calls,
multiple effects and hardware reads stay visible. A sole call argument
remains evaluated once. Custom frames still bypass cleanup. Prologue,
hardware, frame, Swift state tests and the build pass. LANG-2 uses the
existing engine stages without adding a language registry.

### VALUE-2e · Review the JNI regression as a design failure

The minimal test had a branch opcode without the conditional PC effect
that the ARM64 binary actually carried. The query conflated conditional
control with conditional data and trusted adjacency over explicit CFG
facts. Share the PC-write proof with both thunk paths. Both branch forms
now preserve the data input on a sequential edge. A contradictory fail
edge, incomplete lift or extra write on either arm stops the query.
The JNI binary still calls FindClass. Six focused tests and the build pass.
Section 9 now requires this review when a regression turns up.

### VALUE-2f · Use the nearest proven dispatch pointer

Reproduced a stale objc_msgSend after overwriting the upper half of the
saved pointer. The old spill walk compared only base and starting offset.
Both Objective-C and C++ now stop at overlapping or indexed writes, base
changes, calls and block boundaries. Adjacent words remain independent.
Legacy unsized copies require identical addresses and a full pointer
source register. C++ shares the register query and distinguishes entry
from a barrier instead of guessing after 16 instructions. Call recovery,
JNI, checked-result and cplusplus-virtual tests and the build pass.

### VALUE-2g · Share conditional source lookup

InstructionMapper no longer walks instructions and effects to find a
single register source. It still checks that replaying a selected value
or address is safe. RegisterInputs distinguishes a select from a missing
definition and checks partial writes and block boundaries. Section 5 now
records where the shared query applies and why argument collection and
return-call folding have separate responsibilities. Six focused tests
including syscall, select, JNI and call recovery pass with the build.

### FLOW-1a · Preserve the other slots of a guarded packet

A packet setting one register unconditionally and another conditionally
sent an old constant down both arms of a diamond. The transfer function
classified an entire instruction by its first nonlinear effect. Applying
each effect in order fixes both slot orders and removes the separate
nonlinear and conditional kill walks. SSA would inherit the same faulty
transfer. Reaching definitions, entry restoration, packet, SIMT, call
join and syscall tests and the build pass.

### FLOW-1b · Evaluate memory versions on a diamond

A load saved in a register, and arithmetic derived from it, survived a
partial store to its bytes on one predecessor. Invalidate those expressions
for a possible overwrite through the same base. Adjacent reads survive.
Dropping all possibly aliased producers lost equivalent absolute loads at
a join after unrelated stack spills. Different pointers still require a
separate alias check before replay. All 263 unit files and the build pass.

Keep the fixed-point pass. Packet joins, loop backedges and post-call
entry restoration need correct transfers and input identity. A phi node
would still need those proofs. Revisit memory versions when a consumer
can reuse a saved value across a possible alias and prove what memory it
read. Preserve the distinction between a producer and a replayable load.

### TYPES-1 · Keep type evidence distinct from inferred defaults

Address-of used the pointee width for the pointer. A byte on a 32-bit
target now gets a 32-bit pointer. Use `TypeInfo` at the literal hook,
the existing pointer builder and the shared boolean operator predicate.
Wide literals now carry a real type. A first attempt let the unsigned
fallback for a high-bit mask override signed operands. Preserve explicit
mask types and use the operand context for untyped bit masks. The signed
bias suite covers both operand orders and the explicit unsigned control.
Six focused tests, the cleaned bias fixture and the build pass.

### FLOW-2 · Share overlap and distinguish overwrite from replay

IR elimination uses the same ArchModel.isRead as AST cleanup and the
existing isPlainValue effect test. The old counter map was only queried
for membership. Replaced it with a set and removed a duplicate expression
walk. registerWriteCovers answers whether a write kills a live view,
including a shifted slice. registerWriteDefines still requires a directly
usable value. The shifted view test, five related suites and build pass.

### VALUE-2h · Test what a guard can change

Rebuilding 2832f4c and f8995bc isolated a lost constant when a guarded sign extension writes a different register. The shared lookup now checks both arms for independent plain writes. Overlapping aliases, stack changes for address queries, hidden transfers and opaque effects still stop it. Register and syscall units pass. The original integration case exposed a second independent loss after 634c564, tracked in VALUE-2i.

### VALUE-2i · A captured read survives a store

After the guard fix, the same integration case passed on 8e85371 and failed on 634c564. Replacing a lifter temporary with a load erased the capture point. Preserve the temporary when substituting a direct load. The same store still invalidates an ordinary reload and an unknown snapshot still blocks fallback. Tested both forms, syscall lifting and the original x86 integration case unchanged. For future regressions, compare each lost output independently. A single fixture can exercise several broken invariants.

### REGION-1f · One placement rule for Swift source parameters

SwiftSignature owns argument completion, types, labels and dispatch metadata. Lifting and structuring now consult the same bank and slot instead of sorting by artificial register numbers. Prefer the convention's argument roles. The Swift throws test caught a fallback treating explicit error storage as an ordinary argument. Bound inferred slots to the actual argument banks, leaving context and result storage alone. Ten focused Swift suites and the build pass.

### REGION-1f · Exercise the public signature helper

The full unit run found a test invoking the former private method through an untyped builder. Call the exported helper directly and use typed argument storage in the same fixture. Check the fixture with Deno as well as running it. When extracting a method, search tests for calls through untyped receivers too.

### LIFT-1 · Validate ESIL access lists once

An untyped aeafj result could turn a malformed write list into evidence that a parameter was scratch storage. Check the four consumed lists in Radare2Client and cache missing facts separately from empty lists. Swift and native input checks share the profile's alias comparison. Added malformed, absent, empty and cached-result cases. Type checking, five focused suites and the build pass.

### REGION-1 · Drop the forwarding call pass

Only Structurer and a Swift fixture constructed CallRecoveryPass. Both now invoke CallSiteAnalyzer directly. The old class added no ordering, storage or validation. Three focused call suites and the build pass. Keep a separate pass only if it owns a scheduling decision or a transformation.

### VALUE-2 · Compare the operands at their read point

A separate eight-instruction scan replayed a load through an intervening store. The reproducer failed before the change. Use registerDefinitionBefore for the same block, check intervening stores and address writes, and let an unchanged definition survive a longer distance. The new tests cover a call, a store, an overwritten base and ten harmless instructions. Six focused suites pass.

### LIFT-1 · A register jump is control flow

A typed indirect jump with no mnemonic became a call to its register. The mapper had one exception for a particular spelling of an ARM branch and register. Check the IR transfer kind after handling tail calls. Tests now exercise a normal register, a custom name and verified forwarding. Five focused suites pass.

### TYPES-1 · Drop an unread annotation

IRBuilder's last three explicit any casts hid an optional method already present on the host and a string annotation on memory references with no reader. Only IRConstant carries resolvedString. Use the same safe address check for folded and immediate values. Six focused suites pass. IRBuilder, Structurer and InstructionMapper now pass no-explicit-any together.

### SIMT-2d · Recover a per-thread predicate

Verified the sm_110 ptxas backward-branch sample with aoj and drpj. ISETP.NE.U32.AND with P0, discarded second result and PT combining input compares a 32-bit register against an immediate. Match the control bits because r2 prints the same modifiers for other forms. Bind the comparison to a one-bit register, with the same guard as MOV. Keep changed compare modes, other combiners and ambiguous profiles opaque. Tested both branch snapshots around a predicate overwrite, a disabled path and conflicting facts. SIMT, packet and reaching definitions pass. A separate generated-C probe exposed a folded true becoming a string at address 1, now tracked in SIMT-2e.

### SIMT-2e · Keep the result width separate from input width

The live SM110 probe rendered a true predicate as a string and a pointer because the folded value inherited its operands' width. A one-bit store now keeps the low bit in both the register map and the IR and skips address lookup. A synthetic profile reproduced the query for address 1 before the fix. The generated code now uses a boolean and a numeric condition. Four focused suites and the build pass.

### REGION-1 · Combine flag and register cleanup

Two forward searches walked every statement list separately and disagreed about crossing control flow. Track exact overwrites once in reverse order. Stop at control or observable effects. A read of any overlapping register view protects the original store, including a named low half from a custom profile. Keep self-reading flag updates and preserve declarations. Four focused suites and the build pass.

### LIFT-1 · Decode comparisons at the instruction boundary

InstructionMapper now receives a comparison kind and its inputs. Ordinary comparisons use the same flagComparison proof as branch and checked-call recovery. A new test supplies stale displayed operands alongside a lifted comparison. Sign tests use register read identity. Conditional comparisons and ARM result writes have one decoder each. Nine focused suites and the build pass.

### LIFT-1 · Require a write before discarding an input

A partial ESIL parse lost a parameter because a nonempty string counted as a complete lift. Keep reported inputs unless a fully lifted straight-line leaf demonstrates the full write and no previous read. Check the original case and a profile with a different scratch register. This replaces a hardcoded rax check. Seven focused suites and the build pass.

### REGION-1 · Reuse the overwrite proof after temporary propagation

A third scan in AstFixup handled a full write over a narrower view. Use that storage rule in the same reverse traversal after temporary propagation and at the final cleanup boundary. Added full and partial write tests. Both placements remain because inlining creates new neighbors. Five focused suites pass.

### REGION-1 · Discover frame locals during address rewriting

Stack-address recovery was recursively rewriting arbitrary object fields and collecting all variable references again. Use the shared expression traversal, numeric offsets and operator IDs. Return just the names introduced during that walk for declaration recovery. A typed load retains its access width, and an offset at the frame boundary stays explicit. Four focused suites pass.

### REGION-1 · Bind Swift getters in their own statement list

Moved Swift getter recovery next to setter recovery and small-string decoding next to the Swift ABI helpers. The old object walk descended into both arms and could reuse one source for several getters. Use the typed expression walker on a single condition or statement, leaving nested bodies to their own traversal. Added nested and ambiguous cases. Five focused suites and the build pass.

### TYPES-1 · Traverse actual call inputs

Replacing the untyped object walk in parameter renaming exposed two missing reads. The shared AST child table includes the indirect callee and receiver before the arguments, so all three are now visited before result storage is killed. A test reads the input as a callee and the return value through the same register. Five focused suites pass. AstFixup, PrologueEpilogueFilter, InstructionMapper, Structurer and IRBuilder pass no-explicit-any together.

### LIFT-1 · Read frame roles from typed operands

Restored tail branches belong with ARM64 frame decoding. Replace formatted comparisons against sp, fp and lr with full-width typed operands and profile roles. Reject an indexed restore, a narrow stack update and a transfer through the restored link. Tests use custom register names and a misleading display operand. Five focused suites pass.

### FLOW-1 · Return traversal results directly

The saved-load diamond passed under Deno but failed under CFabric with and without optimization. In an isolated build mayAlias returned true for the overlapping store while a boolean set in a visitor method remained false outside the callback. Return a match directly via someIRExpression, sharing traversal with walkIRExpression. Applied the same rule to saved source values, released stack reads, byte-swap liveness and result writes. Six focused suites pass and test-cfabric-defs now matches Deno in both native modes. Include this native target whenever changing saved-load validity.

### SIMT-3a · Preserve the call guard through mapping

The register form can arrive as rcall without a fallthrough edge. Capture the guard on the call itself so summary consumers can still see that it may be skipped. Use an unknown guard for missing facts. The mapper emits one call on the guarded path. Verified direct and register SM110 output followed by a live assignment, plus disabled, missing and unconditional predicate cases in focused tests. Device execution remains unverified.

### SIMT-3b · Recover skipped exits from the decoder

A guarded SM110 EXIT at the function entry lost the entire function in af. Fixed this in radare2 0f757697de by applying the existing conditional operation modifier to traps and sharing the conditional return fallthrough path. All 24 SASS and PTX tests passed. r2dq accepts the old trap and the new ctrap class. Live pdq shows the guarded opaque effect followed by the assignment on the skipped path. Do not assume a scalar function return or synchronization without execution traces.

### LIFT-1e · Use the decoded operation in the mapper

InstructionMapper now uses comparison inputs, typed calls, address operands and the width of the address. It only forwards mnemonic text for display. An adjacent flag-setting subtraction can supply the stored result if the register read and write agree and there is no other effect. CCMN adds its operands and cannot be consumed as a subtraction. Tests contrast CCMP, CCMN and FCCMP and distinguish address computation from a load with the same unknown display text.

### Upstream verification · Capture and skipped edges

CFabric 2e664a9b fixes mutable captures in TypeScript object methods. The original reaching definitions test from 9c9a53b now matches Deno in both native modes. The full CFabric TypeScript suite passes. Keep the simpler direct search result in r2dq. Radare2 13a9e4b340 reports conditional indirect calls and their skipped edge. All 25 SASS and PTX tests pass. Live pdq preserves the call through r2 and continues after it.

### LIFT-1 · Keep decoder proofs separate from literal reads

A PC-relative address alone does not prove a constant. The instruction adapter checks the profile and PC operand, then lifting matches the exact address and a 32-bit read. Xtensa retains its own L32R proof. Both use the same checked word reader and integer semantics. Short, malformed or unknown-endian reads remain memory. Register jumps use the register operation class or the decoder fallback. ARM32, Xtensa, address validation, mapper, packet and SIMT tests pass. IRBuilder still selects target-specific adapters. A dispatcher abstraction would only move those selections elsewhere.

### REGION-1g · One return cleanup per changed region

The same traversal now folds a returned value and removes the consumed standalone call. Reuse the call-range check for later expressions. Share the two return inlining sites and rerun cleanup only when inlining moves a return. Both sites are needed because dead code removal can expose a return tail. Skip try regions whose finally clauses can read registers after a return. Tests cover a nested single call, the finally continuation, joins, overwrites and opaque effects.

### REGION-1 · Finalize declarations after the last region change

Structurer still orders the per-function stages. AstFixup owns final register naming, the closed call-free sweep, stack arrays, declarations and guarded results. Fold identity copies and first assignments in one postorder traversal. A nested identity copy must disappear before checking references to an outer declaration. A pointer store or an initializer reading incoming state must survive. Keep the early pass that supplies names to region construction separate from the late pass after register names are final. Use the same native language selection for C and its C++ spellings including cxx. The debug trace now records finishDeclarations for this stage. AST, call live-out, prologue and lossless lifting tests pass.

### LIFT-1f · A computed address does not establish a string

Compared /bin/ls at 81cfc00 and acdd394. The latter recognized the shared lea class on an ADRP page immediate, then interpreted the first byte of a writable global as the string "P". Keep ordinary immediate values in ExprMapper. Only a decoded address operand needs load suppression and its associated string lookup. The focused test reproduces the page, rejects even a successful string lookup and keeps an actual address computation separate from a load. With the fix, /bin/ls matches 81cfc00 ignoring whitespace.

### SIMT-3c · A return register does not prove a call executed

Two SM110 calls gated by p0 and !p0 and the same target predicate exposed a cross-guard substitution. The call facts nested the first call inside the second, then call cleanup removed the original. A guarded producer may never write the result. A guarded consumer cannot own an unconditional call. Apply both rules to register and copy recovery. A shared result may still be read from its register. Test each side independently and keep the existing unconditional nested call. Added a generated-C fixture to check-address-semantics.ts. The harness selects lanes and counts direct calls, register calls and opaque exits. All 49,152 simulated checks pass at -O0, -O2 and -O3 with UBSan. These checks do not model hardware exit or synchronization.

### Verification boundary · What remains to establish

Use the packet contract in radare2 doc/vliw.md. A live KVX swap exchanged r0 and r1 and pdq returned the second argument. The GNU C6x fixture 11bd41202afe8307 exposed a b0 guard, a five-cycle delay and a b15 write at cycle one. The big-endian C64x fixture 0041bd10 exposed the same branch target and delay. Both parents reported modeled false. Each produced one opaque effect and preserved the target. Neither observation establishes cycle-by-cycle execution.

The [SM110 runtime fixture](../test/scripts/check-address-semantics.ts) supplies the initial active mask and counts opaque effects. The native and JavaScript plugins agreed on both guarded calls and the guarded exit. This verifies predicate placement. No independent device or cycle-accurate emulator traces were available for the five remaining checks. Record the input bytes, initial state and observed state at each relevant cycle or instruction before changing a fallback.

### Series verification · 91a6c7d to 8178ef8

A clean export of 8178ef8 passed make and make test with Hermes enabled. All 263 unit files, 233 integration cases, 60 round trips, 336 rebuilt program runs and the runtime suites passed. No integration cases were skipped. The CFabric plugin and both native parity modes passed. The SASS and PTX suites in radare2 passed all 25 cases, and make test-ts passed in CFabric.

The series removed 329 net production lines and added 1,532 net test lines. Deno no-explicit-any diagnostics went from 483 to 337 in src and from 600 to 561 in tests. Follow remaining uses when modifying those paths. The trace requirements above remain open.

### LANG-1 · Keep field handles distinct at CIL joins

A diamond returning two different ldtoken values chose whichever predecessor ran first. Both handles printed as __token:RuntimeFieldHandle(). Compare the decoded expression shapes including metadata, types and invocation kind. Use the existing unresolved stack slot on disagreement. Both predecessor orders now agree, and identical tokens still flow through. The CIL recovery, C# rendering and loop suites pass. No standalone integration spec matched the csharp filter.

### STORAGE-2 · Rewrite expressions without mutating metadata

The old property walker tried to assign through a frozen call argumentStorage array. Use the existing postorder walker and stop at nested blocks when resolving definitions for one statement. The statement-list walk supplies each block's own definitions. Use typed operators and fields. Reject malformed offsets before they can claim the first field. Tests cover a frozen register list, a nested index and a malformed field preceding a valid field. Typed memory, AST traversal, fixup and address mapping pass. TypedMemoryAccess dropped from 15 explicit any uses to zero.

### TYPES-1 · Read operand and control-flow facts directly

The delayed transfer pass already has typed offsets, switch cases, edges and ESIL. JNI now reads the call target and operandName, so a display string alone cannot identify a register. The JNI test uses an ArchModel built from a synthetic profile and checks that a printable impostor stays unresolved. Delayed control flow, SPARC, MIPS and JNI tests pass.

### TYPES-1 · Preserve callable evidence through analysis

Carry the existing Swift and native signature union on parameter types. Require a known scalar width or the parser's explicit zero marker. Swift reads the self register from the metadata client. Native block validation uses the shared layout decoder. An omitted size permits an offset and type check on a header but cannot establish a memory range. Callable, Swift, metadata and typed memory tests pass. No explicit any remains under src/analysis.

### LANG-2 · Require exhaustive Kotlin when expressions

An assignment before a partial switch vanished on the unmatched path when the renderer folded the next return into a when-expression. Require a default or a proved exhaustive switch, a final arm and one shared destination on every non-throwing path. The renderer reports whether it consumed a return directly. Remove the dynamic renderer flag and output prefix check. Tests cover partial and complete switches and an unrelated return. Both focused suites and all 20 Kotlin integration cases pass.

### TYPES-1 · Share JVM expression facts

Declare the existing optional metadata only on the nodes that own it. No wrapper or extra runtime fields are needed. Both renderers and the idiom passes now read the same typed facts. The resolved constructor method already contains the parameter descriptors, so remove the second copy. Dalvik fixtures use real IR registers. Six focused suites, 20 Kotlin and four Java integration cases pass.

### LANG-2 · Include all catch bodies in Kotlin liveness

A pure assignment read only by a clause-specific handler was deleted. firstAccess now visits structural AST children, including individual catch bodies and switch guards. Keep evaluation order for assignments and require both if arms to overwrite a value. A write confined to one handler cannot kill it for the others. The regression keeps the handler input and drops an unrelated assignment. Kotlin semantics, rendering, AST traversal and Dalvik throw suites pass.

### Type audit · 5031677 to 8a9f316

Deno's `no-explicit-any` diagnostic count fell from 337 to 230 in src
and from 561 to 543 in test. The analysis directory reached zero. The
largest remaining file is Radare2Client with 40. Recheck each tree with
`deno lint --no-config --rules-tags= --rules-include=no-explicit-any --json`.
This measures explicit uses only. Replace casts where the data has a
clear owner or a decoder can reject unsupported shapes.

These stages added five net production lines and 251 net test lines.
The original tracker remains at 35 of 38 main items and 97 of 102 nested
items. The new follow-ups above have separate verification criteria.

`make` and `make test` passed with Hermes enabled. The full run covered
263 unit files, 233 integration cases without skips, 60 round trips,
336 rebuilt program runs and the runtime checks. The JVM changes landed
during that run. All 263 unit files, 20 Kotlin and four Java integration
cases passed again on 8a9f316. CFabric plugin and parity checks passed.
Loading the local bundle directly kept the installed plugin intact and
produced identical output for /bin/ls against the previous series.

### Target widths · Read C types from the active data model

The previous C parser made every pointer 64 bits and ignored the target's
long width. The IR pointer factory instead copied its pointee's size.
Use the cached base types for pointer depth and scalar widths. Explicit
type widths win, including a size_t that differs from pointer width.
A missing width in a supplied table stays unknown. Standalone C parsing
without target metadata retains its historical default. The IR factory
takes an explicit width or reports zero. The main signature and receiver
use the available target width.

The first new assertion failed on unsigned long int ** with 32-bit
pointers. Tests now cover ILP32, LP64, LLP64, missing long and distinct
size_t. The parser, signature, metadata, propagation, flow, callable,
memory, ternary, reaching definitions and JNI checks pass.

### Target widths · Use one struct layout per metadata snapshot

Named types and memory recovery used separate field extent calculations.
Reconstructed fields assumed eight bytes for pointers and long. Even an
explicitly listed record changed size when embedded by the fallback.
Decode tsj once, fill missing records from the type store with the cached
base sizes, and use that map for named widths and field lookup. Incomplete
records have no known stride. Keep the raw rows available for callers.

The target layout tests reproduced the 32-bit and nested-record failures.
They cover all three data models, missing widths, explicit field sizes,
nested arrays and one query per table. Nine focused suites and make pass.

### Target widths · Use the same evidence for fixed and scaled indexes

The new 32-bit long array failed at a constant offset. Scaled access to
char ** also lost the pointer layer. Resolve one element width for both
forms, retain one star per remaining pointer level and reject incompatible
machine widths. A typed stack local such as char *items[8] uses the same
base table. Unresolved element widths keep the original memory expression.
Tests cover fixed, scaled, stack and mismatched accesses for long, size_t
and pointer vectors on ILP32, LP64 and LLP64. Eight focused suites and
make pass.

### Go identity · Match the source of projected words

Two distinct definitions called same collapsed into one interface. The
same comparison also joined struct fields and string halves. goValueWords
already shares a source node across a decomposition. Require that node,
the ordered word index, source type and representation. Preserve the
individual expressions when the sources differ. Apply the same rule to
the final unsafe.String fold. The tests exercise both word orders and
a mismatched representation. All six focused Go suites and make pass.

### Go identity · Follow IR definitions without formatting them

A saved stack address was lost when its register printed like the defining
expression. Compare through sameIRValue in the register and memory walks.
The regression covers that collision and a self-referencing register.
Share the mapper's operator tables with Go recovery. Unsupported operators
take the existing generic mapping path. Multiple return values now use
the same `TypeInfo` contract as a single result and parameters. Remove
the remaining explicit any casts from Go recovery. Six Go suites and
both expression mapper suites pass.

### Hermes identity · Prove the iterator registers

Two separate calls to makeObject printed alike, so for-in recovery
removed a call. Require the four setup variables to match all four
iteration inputs, and keep the original loop if it writes a state
variable. Tests cover repeated calls, mismatched state, a clobbered
cursor and the two valid loop shapes.

Remove the local operand copy and read typed mnemonics and jump targets.
OPEX index can be a numeric argument ordinal or a register name. The
memory, jump table and delay slot paths now reject numeric register
indexes. Six focused suites and all five Hermes integration cases pass.

### Width and identity review

From 1afaa72 to 6a114fd, explicit any diagnostics went from 230 to 208
in src and 543 to 529 in test. Production grew by 19 net lines and tests
by 348. Type checking and formatting passed for all 32 changed TypeScript
files. The original 35 of 38 decisions and 97 of 102 nested items are
unchanged.

Replayed tj from the x86 and x64 Windows fixtures, Linux i386 and x86-64,
Darwin ARM64 and SPARC32. Pointer depth, long, unsigned long int and
size_t matched all six fixtures across three data models. For typed memory, unknown
field widths prevent inferring a record stride. Field extent alone still
cannot prove trailing padding. Standalone parsing without target metadata
retains the existing 64-bit default. Audit renderers that use a spelling's
default width when a concrete type size is available.

The final build passed 264 unit files, 233 integration cases with no
skips, 60 round trips, 336 rebuilt program runs and the runtime checks.
Go runtime and aggregate tests passed on Darwin ARM64 and Linux AMD64.
CFabric plugin loading and native parity passed. All 773 lines of the
local bundle's /bin/ls output matched the previous series byte for byte.

### Target facts and metadata

Use register bank, offset and width to identify fixed views. Bind roles after
selecting the target so a fallback register width cannot select AArch64.
Keep ESIL flag writes for wrapper verification separate from arithmetic width.

Share the loader table across Swift, Go and C++. Keep point queries separate
because a covering symbol can explain an interior address without identifying
a method entry. `getFlagAt` selects one validated flag so name resolution
uses the same result. Search overlapping strings in one index.

Across `284196d..744c467`, the 16 production files gained 10 lines overall.
Explicit `any` diagnostics in the touched files fell from 58 to 31 in source
and from five to zero in tests. Other transport records still need validation.

### Renderer audit · Stage dependencies

| When | Required evidence and lifetime |
| --- | --- |
| Decode a call | Dalvik register lists count words. JVM stack entries count arguments. Convert once at the register boundary. CIL and C# share the receiver rule for constructors. Keep extra inputs unless IL2CPP evidence and the signature identify a hidden null slot. |
| Prepare the AST | Recover Kotlin names and idioms before iterator loops. Reserve the recovered names. Run these mutations once per prepared function and body, before jump cleanup and `beforeRender`. |
| Analyze the final body | Recompute JVM ranges, Kotlin return nullability and local facts after edits. A changed bound or a live induction variable can invalidate a range. A replacement function or body requires fresh preparation. |
| Resolve Swift runtime values | Use the target pointer width and statement order. The current witness layout requires 64 bits. Fork the environment for nested bodies, discard writes at joins and invalidate loop writes before entry. Keep unproven loads explicit. |
| Emit source | Select syntax from the resulting facts. Kotlin needs the same lock at release and a proven default argument layout. Keep unmatched monitor operations and ambiguous default calls visible. Vala bindings and rendering share scalar names. |

Walk structural fields in one order. The mutable walker records parent
slots and rereads them before visiting. This preserves replacements made
by earlier callbacks and excludes children appended after scheduling.
A second read scan is needed only for tuple targets that can share an
array with earlier operands. The traversal regression covers a switch
guard and a composite field inside a catch clause.

Two C++ handlers can have identical clauses and different bodies.
Match a shared pad by its address as well as its clauses. The regression
in [exception synthesis](../test/exception-synthesizer-test.ts) uses one
owner, a region sharing its handler and a third region with another pad.

### Renderer audit · Validation

Compared with `1fe9815`, the audit through `3548cb5` removed 365 net
lines from code generation and 124 from production overall. Kotlin went
from 2,327 to 2,204 lines and Swift from 979 to 824. Tests grew by 439
lines. These counts exclude the independent contract verifier. All 43
changed TypeScript files type-checked. Explicit `any` counts fell from
56 to zero in the 35 source files and from 32 to five in the eight test
files. The remaining five are C# signature fixtures.

The isolated full run passed 264 unit files, 228 integration cases,
60 round trips, 336 rebuilt program runs and the runtime checks. All five
skipped Hermes cases passed separately with locally built plugins for
the installed radare2 ABI. Later changes passed the affected suites,
including the 20 Kotlin cases after the nullability fix. All 773 lines
of C output for `/bin/ls` matched the baseline.

ADI Debug and Release passed. The optional Digues checker still stops
at a raw `nf` flag. All 44 Night bodies matched the baseline byte for
byte. Comparing eight methods in each app build showed only two reads
of `DateComponents` witness offset 64 now printed as `.size` in each
build. Existing ESIL placeholders in the apps remain unresolved.

### Renderer audit · Effects, arguments and identity

An unread Kotlin array lost an effectful element. Use the same effect walk
for both Kotlin stages and IL2CPP, with explicit policies for loads and
intrinsics. Decode Dalvik register lists once and project high words only
on the register path. JVM stack arguments already represent whole values.

Share continue detection across Rust, Swift and Kotlin. In a lowered Kotlin
loop a one-shot body lets continue reach the update after cleanup. Compute
counted ranges after mutable hooks so a replaced bound is visible.

ARM comparisons require matching read provenance and both ordered operands.
Swift tests the same relation for split values. C++ compares selector
storage and Dalvik compares copied cleanup operations, including call targets.
The focused integration run passed 44 Java, Kotlin, C++ and Swift cases.

### TYPE-1 · One type value

Types had two representations. `TypeInfo` carried every fact that
analysis and rendering read. A tagged `TypeDescriptor` family
(`PrimitiveType`, `PointerType`, `ArrayType`, `StructType`, `EnumType`,
`ReferenceType`) existed beside it, but no producer built a struct, array,
enum or reference. `TypePropagator` kept member, index and dereference
branches for those kinds that could never run. Go recovery tagged copies
of `TypeInfo` with `kind` so that two pointer predicates agreed.

Remove `TypeKind`, the descriptor interfaces and the unused `Endianness`,
`OperandKind`, `MemWidth`, `RegisterRole`, `RegisterInfo` and
`CallingConvention` declarations. A pointer is `TypeInfo` with `isPointer`
and `underlyingType`. An array sets `isArray` and `arraySize`. A struct is
a named `TypeInfo` whose fields come from `StructLayouts`, read from `tsj`.
`FunctionType` keeps its signature fields without a kind tag. Scripts no
longer see `ir.TypeKind`.

Structured output now writes `kind: "function"` for a signature and
`kind: "type-info"` for everything else. Widening a pointer into a narrow
register now records `uintptr_t` at the target pointer width.

Type checking reported the same 101 existing test diagnostics before and
after. 264 unit files passed. The CFabric build passed 228 integration
specs with 5 skips, matching the baseline. C, Go, JavaScript, Python,
Rust and Swift output for /bin/ls matched byte for byte. The JSON
output changed only in its nine `uintptr_t` entries. Production code
lost 212 lines.

The integration harness accepts a CFabric build through `PLUGIN`. Loading
the native plugin with `L` produced the same output as the bundle and ran
about five times faster.

#### TYPE-1 follow-up · One type per declaration

A refined declaration used to keep its old type in `typeInfo` while the
renderer read `typeDesc`. Both analysis and rendering now use `typeInfo`.
Scripts should use that field too. The schema v1 writer still emits
`typeDesc` as a reference to the same entry. A function's signature stays
separate from its inferred result type.

Decode external call types with `signatureType` and preserve existing
`TypeInfo` values. Build pointer layers before an outer C array. Stack
arrays and input buffers use the same array constructor. Preserve opaque
declarators when an element count cannot be proved.

Use `typeShape` for typed operands. The parser keeps the original spelling's
qualifiers and target widths in a weak map keyed by the type. Check the
current name before reuse because scripts can rename a type. Apply later
width and signedness refinements when reading the shape. Only immutable
syntax is shared across targets. Language adapters still accept raw runtime
descriptors and choose their own spelling.

From `aaf105f` through `8353f32`, the number of source files referencing
`parseCTypeShape` fell from 27 to 9. Production code lost one line overall. The build
and focused checks passed. Type checking the unit files reported 88 existing
diagnostics, down from 90, with no new diagnostics.

A comparison of `/bin/ls` main at `aaf105f` and `79940d2` matched in 12
source languages including Kotlin. JSON and S-expressions changed. After
resolving JSON type references, only nine declarations changed to match
their refined `uintptr_t` types. Rust exposed a string conversion issue.
The subsequent fix emits a terminated string pointer for a C byte pointer
parameter. The array and Rust fixes received focused checks. The full
integration comparison remains for the next full run.

### Keep indexed memory accesses intact

Two consecutive string pointers gave every nonzero index the second string,
even for stores. Drop the mapper's table sampling and conditional expansion.
A future fold needs an immutable table, a proven element layout and bounds
for every reachable index. Only loads qualify.

### Resolve selectors at the load

Use the same reaching definition and block boundary for selector slots and
global addresses. Scanned arguments carry their defining instruction.
A missing point, clobber, partial read or store cannot justify substituting
a selector string. Hardware register metadata takes precedence.

### Share IR reads and effect traversal

Loop recovery and dead code elimination now collect register inputs with
the same expression walk. Include store addresses, conversion widths,
sampled callees and flag results. Keep register destinations out of the
read set. Search nested expressions for device reads and state barriers
with the same walker. A device store alone does not count as a read.

### Unify argument replay checks

Snapshots identify the frozen read and scans supply the producer. Both
check possible writes to overlapping views through the call boundary,
including guarded updates, conversions, opaque state and call clobbers.
Instruction mapping uses the same write query for later effects of a
producer. A possible write blocks replay even when it cannot kill a live
input on every path.

### Retain path-dependent arguments

If a guarded arm writes an argument, a scan must keep the register at the
join. An older constant describes only the skipped path. Entry liveness
and argument recovery now use the same nested write traversal.

### Protect indirect stores and device reads in AST cleanup

A variable-shaped by-reference store consumes its address. Treat it as
observable and exclude it from ordinary register writes, branch folding
and substitution. Standalone device reads also survive reduction. Opaque
and system calls remain observable regardless of a purity hint.

### Count AST register reads once per function

Unread assignment cleanup previously walked the whole function for
every candidate. Count input occurrences once, then subtract the current
assignment's reads and restore them only if retained. Use one read policy
for prologue cleanup, return recovery and unread writes, including legacy
register callees and shared tuple targets. Keep the separate backward
overwrite check for writes that are dead only along a straight-line run.

### PACKET-3 · Reject conflicting timing evidence

A modeled flag and parsable ESIL cannot schedule effects across issue
groups. Keep delayed transfers, multi-cycle NOPs and operand accesses
outside E1 opaque, including the high half of a pair. The packet suite
checks contradictory metadata. PACKET-3a and 3b still need observed
visibility cycles and next PCs for both branch outcomes.

### SIMT-2 and SIMT-3 · Preserve guards with conflicting scalar ESIL

A scalar assignment could bypass the SIMT adapter, deleting a call guard
or replacing an opaque memory access. Route structured SIMT instructions
through the adapter first. Scalar writes cannot kill an entry value on
all lanes. Tests inject contradictory scalar effects into a call, load
and unknown operations. These tests establish conservative lifting only.
Fault behavior, post-transfer masks and barrier release remain unverified.

### Reuse register reads for ABI input inference

Remove the reflective expression walk from register input recovery. Skip
only proven cancelling subexpressions, so sibling address and data inputs
still count. Entry input inference kills only unconditional covering writes.
Xtensa, packet and register definition checks pass.

### Honor frozen address bases

When reaching definitions freezes a memory base, resolve it at its read
address. A frozen entry input cannot acquire a later constant. Reject
invalid offsets and nonnumeric bases before querying metadata.

### Carry device effects through address mapping

Fixed symbols apply only to fixed addresses. Keep base, index and mask
for dynamic references and preserve device metadata even when an access
also has a symbol or its address cannot be folded.

### Prove receiver field access at the use

Replace the function-wide search for any receiver copy with a reaching
definition at the access. Reuse entry liveness when a function has class
fields, and require the source to be live at the copy. Pass Swift setter
recovery the instruction that loaded the field. Clobbered, later or
unproven copies fall back to memory.

### Classify operand-only writes consistently

Use the same operand fallback for entry facts and replay. Comparing a
register or jumping through it leaves its incoming value live. A later
assignment to an alias invalidates it. Include conditional-call guards in
the shared explicit read set.

### P0 · Separate call inputs from checked return values

The scan reused the input string of getenv after a branch on its result.
Stop register argument scans at calls. When a unique predecessor checks
the result and the successor prepares the next argument, keep the first
register live even without a prototype. On /bin/ls the second strtonum
now reads x0 assigned from env_columns2 and retains all four arguments.
The producer executes once. A second predecessor blocks this inference.

### P0 · Recover locals across split stack allocations

Use entry stack adjustments to distinguish saves from locals with the
same displacement. Keep FP anchored across later allocations and resolve
expanded addresses to the corresponding declared object. Preserve byte
offsets and load widths inside a slot. Drop fixed frame setup only after
its last external read disappears. On /bin/ls the save of x24 no longer
initializes the buffer, both strtonum calls take &var_70h, and the window
size read stays 16 bits at byte two. The rendered main has no raw SP or FP.

### P1 · Use a named result on its fallthrough path

Forward a newly materialized immutable local through exact register reads,
including the condition and the fallthrough of a guard. Stop at incoming
edges, overlapping writes and effects. The second strtonum on /bin/ls now
uses env_columns2 directly. The first path still needs its register across
a jump. Use target pointer width when declaring the local.

### P1 · Keep relocation slots distinct from strings

The first pointer of the getopt_long table in /bin/ls starts with two
printable bytes. psj returned "sJ". Consult the cached relocation and
rebase indexes before accepting guessed text. The fourth argument now
retains the table address. Named relocations and unnamed rebases both
have focused tests.

### P1 · Preserve partial global field addresses

When an access fits inside an object but does not match an entire member,
keep the object and its byte displacement. Share the typed byte offset
calculation with stack subfields. A crossing access stays unresolved.

### P1 · Short-circuit consecutive guards with the same exit

Combine adjacent guards in order when both jump to the same target.
Reject another entry into the second condition or its setup. On /bin/ls
the two chains of option comparisons retain all six calls in order and
the function drops from 65 gotos to 60.

### P2 · Resolve producer and sharing together

Call recovery now finds a result producer and checks its intervening uses
in one lookup. Shared IR register reads and writes replace private walkers,
so a conditional overwrite also blocks unconditional nesting. Covered by
the guarded overwrite case in `callsite-analyzer-test.ts`.

### P2 · Merge recovered arguments by slot

Remove whole-list scores and the special SysV format repair. Preserve
calls and conditional moves, prefer resolved literals to raw registers,
and retain the sources of mixed results. Complete printf arguments once.
Skip stale stack snapshots after contiguous outgoing stores and defer
the Objective-C scan when a super dispatch snapshot suffices. A two-slot
regression needs a literal from each source. The /bin/ls output stayed
byte-identical through the two P2 changes.

### P0 follow-up · Keep variadic import prototypes

For imports missing an afcfj signature, use the existing named type
lookup. Preserve the ellipsis when deriving the fixed argument count.
The ABI still decides where extra arguments live. On /bin/ls ioctl
now receives x8 holding &var_60h, and errx receives x23 for its %s.

### P0 · Preserve indirect writes in declaration merging

A store through a pointer reads its address. Keep both *p = value and
*p = p even when p has a pending declaration.

### P0 · Diagnose missing local assignments

Track non-escaping top-level locals through structured branches. A read
is suspect when any continuing arm lacks a write. Report the site without
inventing an initializer. Stop at unsupported control flow and exclude
registers and address-taken locals. The /bin/ls error slot is explicitly
zeroed before the first branch.

### P0 · Keep the ABI slot at a bypassed definition

The first strtonum argument inherited w0 from a load on a different
path. A bypassed write establishes neither the argument nor its width.
Use the calling convention's register view at the merge.

### P0 · Carry named pointers over proven edges

Forward stable pointer results after label placement. Intersect incoming
copies by definition and discard out-of-scope names at joins. Unknown
targets, back edges and conflicting definitions block substitution.
Both /bin/ls strtonum calls and the guarded byte read now name their
getenv result. The tgetent argument also retains env_term.

### P1 · Pass stack object addresses directly

Reuse pointer flow for full-width addresses of known stack locals.
Substitute only direct call arguments. /bin/ls now passes &var_60h to
ioctl. An intervening register overwrite suppresses the substitution.

### P1 · Name addresses within declared global records

Share layout resolution between addresses and memory accesses. Exact
element and field starts retain their absolute address, including
&points[1].y. A byte inside y cannot be rendered as &points[1].y.
Keep width checks for loads and stores.

### P0 · Retain evaluation of redundant guards

Both label cleanup and branch recovery use one rule to discard a
fallthrough jump. Keep an observable condition as an expression statement
so a call in the test still runs exactly once.

### P1 · Recover guards at resolved native continuations

After label placement, reuse the escaping-arm transformation only when
the enclosing continuation is the exact target and the arm has no interior
labels. /bin/ls drops from 60 gotos to 50. The inventory of printed calls
is unchanged. This check compares syntax, not dynamic behavior.

### P2 · Share index and address definitions

Replace three recursive backward searches with one table scoped to a
statement list. Only retain copies, address expressions and simple scaled
indices. Invalidate on overlapping writes, calls, control transfers and
memory stores. A reassigned index can no longer change an earlier stride.

### P2 · Fold constant register lifetimes

Track uses back from the next overwrite in a straight-line run.
Substitute literals only when the entire intervening lifetime is known.
Keep indirect writes, hardware effects, calls, aliases and labels as
boundaries. On /bin/ls this removed 13 lines and 26 register references.

### P2 · Use shared AST traversal for cleanup

Use the statement-list visitor for nested address cleanup and trailing
returns, including catch clauses. Share direct write recognition across
spills, instrumentation and write-only removal. Indirect stores never
qualify as plain register copies.

### P2 · Consolidate reads before overwrite

Count result and copy uses with the same alias scan. The shared machine
read traversal now supports statement scope, including selectors and
case guards without revisiting their bodies. Reuse direct writes for
hoisted initializer cleanup.

### P0 · Retain loads of escaped locals at return

Use shared local facts and one backwards traversal of each list to
identify return tails. Keep slots whose address escaped, such as a parsed
value filled through an output parameter. Avoid a separate search and
slice from every assignment to its following return.

### P2 · Scan argument setup once

At each recovered call, track blocking reads and writes backwards in
the same list. Stop at incoming edges and intervening effects. This
replaces a search for the next call from every argument assignment.

### P2 · Share local naming and definition checks

Collect names through the same AST visitor for declarations and
materialized results. Use the same direct write facts when merging
declarations, removing overwritten registers and counting uses.

### P2 · Distinguish entry at setup from entry at the call

A branch to an argument assignment executes that assignment. Removing
the recovered setup is safe there, while the edge still blocks earlier
candidates. Test both landing positions.

Compared with f3dc64a, the local /bin/ls main goes from 756 to 725 lines,
60 to 50 gotos and 519 to 488 xN/wN tokens. Printed call counts by name
are unchanged. The production diff is 629 additions and 651 deletions.
These are output checks on one binary, not a runtime equivalence proof.

### P0 · Recover conditional Z comparisons with setup between them

For each CCMP work backwards from the consumer's required Z value.
A successful skipped test inverts the guard and uses OR. Otherwise use
the guard and AND. Reject changed inputs, unknown effects and block
boundaries. On /bin/ls the two NE guards and zero fallbacks give
(w13 != 0 && w12 == 0) || w10 != 0. The intervening load remains explicit.

### P0 · Retain a stored result used by the next test

Include uses in the statement that ends a straight-line scan. In /bin/ls
tgetstr("op", ...) now defines x0 once, the store reads x0 and the branch
tests the same value. Other tgetstr calls still fold into single stores.

### P1 · Drop dead address bases on switch back edges

An unconditional while loop whose first operation calls a direct callee
has a known register boundary at continue. Walk only the linear suffix
of a continuing case. Protect explicit reads, ABI arguments, receiver,
error storage and preserved registers. /bin/ls loses 27 x9 and 9 x8 page
loads. The diff contains only those removals.

### P1 · Move shared dispatch tails into the loop

After label placement, move a closed region after a non-fallthrough
switch back inside its infinite loop. Require an edge from the dispatch,
no outside entries and an exact back edge. Retain the shared statements
once. Six /bin/ls jumps to the header become continues or fallthrough.

### P1 · Name type-linked globals from exact symbols

Resolve a type link at its base and at field offsets through the same
object. Accept identifier names from exact flags or loader symbols.
Keep generated names when only a containing section is available.
Storage and global expression tests cover a named object and its
anonymous neighbor.

### P2 · Reuse definition lookup for copied call results

Use the call site's register index to locate the copy. A partial write,
guarded update or intervening control transfer can block forwarding.
Require the producer and consumer to share a block and retain the
existing distance and additional-reader checks. The call-site tests pass.

### P2 · One conditional comparison walk

Branches, selects and materialized booleans use the same backward
walk for one or more conditional compares. Track the required predicate
and its inversion through each NZCV fallback. Retain the width and
signedness of ordered comparisons. Reject discontinuous instructions,
invalid flags and stale operands, including in the two-comparison case.
The diamond fixture now models adjacent instructions on its clean path.
Four focused condition suites pass.

### P1 · Follow resolved switch continuations

After tail recovery the same liveness check can follow jumps to
known labels. Snapshot the live registers at each resolved tail and
stop at unknown edges or effects. The focused test covers direct,
shared and missing destinations. This removes six more x8 and six
more x9 address assignments from /bin/ls.

### P2 · Index instruction positions and array definitions

Use the function's register reader to look up instruction positions
by identity or frozen address. Build positions on demand and preserve
the first occurrence of duplicate keys. ExprMapper now shares its
definition reader across address and Dalvik array queries. A block
boundary prevents inheriting an unrelated array descriptor. Reset
the index on context updates.

### P1 · Reuse the call boundary outside dispatch loops

An unconditional direct call can also kill a scratch address on the
way out of an if arm. Pass its live inputs to both arms, then stop
before the branch. Track initializer reads and preserve declarations.
The last four x9 page writes in /bin/ls now have a proven kill at
getenv or signal. The focused cases cover argument and saved registers.

### P2 · Keep the definition index across cursor changes

InstructionMapper updates the expression cursor for each instruction.
Only invalidate the reader when replacing the instruction list, register
model or block map. A counted lookup guards against rebuilding the
index on cursor changes. Local /bin/ls elapsed time went from about
4.04 s with repeated invalidation to 3.62 s with reuse.

### P2 · Output and cost check against f9b8dec

Compared the baseline and 966756c with separate local bundles, existing
fixtures and serial runs. Used `r2 -NNq -e scr.color=false -i BUNDLE
-c 's main;af;pdq' BINARY`, substituting `sym.delay_sparc_call` on SPARC.
Times include process startup. One sample per build is too little to
claim a speedup. The optimization-level comparison covers ARM64 only.

| Target and fixture | Output lines before / after | Elapsed ms before / after | Output |
| --- | ---: | ---: | --- |
| ARM64 cpp-templates -O0 | 6 / 6 | 340 / 347 | identical |
| ARM64 cpp-templates -O2 | 5 / 5 | 331 / 340 | identical |
| ARM64 switch-calls -O2 | 42 / 42 | 553 / 562 | identical |
| ARM64 switch-calls -Oz | 39 / 39 | 460 / 461 | identical |
| Linux x86-64 loop-for | 9 / 9 | 349 / 357 | identical |
| SPARC32 sparc32-slots.o | 15 / 15 | 312 / 314 | identical |
| Darwin ARM64 /bin/ls | 725 / 673 | 3645 / 3620 | changed |

In /bin/ls, 37 x9 and 15 x8 page assignments disappeared. Gotos to
generated labels fell from 50 to 44 and numeric x/w register mentions
from 488 to 442. The printed call-name counts match. The lone free
zf disappeared and the op capability call now feeds both consumers.
These checks cannot establish runtime equivalence. Anonymous globals
such as global_common144 still need symbol evidence.

Production TypeScript grew by 128 lines across nine files (381 added,
253 removed). The shared comparisons reduced code, while the control
flow and liveness proofs account for most of the added implementation.

### P0 · Protect implicit inputs at address cleanup

Share the AArch64 indirect result register with Swift recovery. Keep
the buffer live for unknown or aggregate results, plus explicit AST
argument storage, floating slots, receiver and error inputs. Skip
conditional and non-ABI calls. Focused ABI and filter checks pass.
The local /bin/ls output is unchanged from fd743b3.

### P0 · Validate the first predicate of a conditional compare

A sign test (MI or PL) cannot be interpreted as signed ordering when
subtraction overflows. Apply the same supported NZCV predicate set to
the initial and conditional pairs. Reject mixed widths. Regressions
cover sign-only tests, unsigned carry and floating operands.

### P0 · Keep dispatch tails reachable on early exits

A break before the final switch still reaches the original tail.
Reject relocation when a break can bypass dispatch or the only default
is guarded. The loop fixture also checks external indirect targets.

### P1 · Reuse instruction positions during call analysis

Pass the current index into argument recovery and use the per-run
reader for consumed producers and indirect targets. Standalone callers
retain address-range lookup. Dart stack slots keep their exact producer
index and use the shared alias-aware write check.

### P1 · One availability check for conditions and values

Move flag preservation into condition analysis. Use the same alias,
device-read and store checks for branches, selects and returned values.
This also catches operand-only stores and writes inside guarded effects.
Seven focused suites pass and /bin/ls output is unchanged.

### P1 · Share assignment liveness across cleanup passes

Use variableWrite for direct bindings and a common transfer for live
reads and full overwrites. Terminal-store cleanup shares the effect
and liveness decision with statement reduction while keeping its
stricter removable-value rule. Join branches into the returned live
set directly. Filter, join and live-out tests pass.

### P1 · Share jump sites and respect control scope

Loop and branch recovery use one traversal. A continue cannot target
an outer loop through an inner loop. A break must also stop at a nested
switch. When moving a loop exit region, check all other direct and
indirect entries to the region. Traversal, branch and loop tests pass.

### P2 · Prefer exact identities inside global objects

When an address has only a covering flag, consult the relocation
and exact symbol at that address. Preserve the byte displacement
if the lookup repeats the covering name. Address and storage tests
exercise both outcomes.

### P2 · Move single-entry case tails without duplication

After closing a dispatch loop, a detached sequence of assignments
ending in a jump or continue can move to its sole case entry. Require
a resolved label and no fallthrough or other incoming targets. Keep
the implicit final back edge. The local /bin/ls loses two gotos and
two labels while retaining the shared destination.

### P2 · Delete speculative argument cleanup

Retire the two later scans that removed return-register literals
based on proximity or a matching first argument. The existing call
slot pass already removes consumed setup and protects later reads.
A focused regression uses the register again in argument two.

### P2 · Forward a dead scratch literal into its store

Reuse the live inputs at a call boundary to fold an adjacent integer
definition and store, including when removing a page address exposes
the pair. Require the exact register, a value that fits both signed
and unsigned views, no address dependency and no later live read.
Keep preserved registers, arguments and floating-point registers.

### P2 · Isolated comparison against fd743b3

Built fd743b3 twice, overlaying only the eleven production files
changed by this series through a2bc3d8 on the second build. This
excludes concurrent IRBuilder and verifier work. Used the serial
command and fixtures described above, with no fixture rebuilds.

| Fixture | Output lines before / after | Elapsed ms before / after |
| --- | ---: | ---: |
| ARM64 cpp-templates -O0 | 6 / 6 | 340 / 333 |
| ARM64 cpp-templates -O2 | 5 / 5 | 331 / 328 |
| ARM64 switch-calls -O2 | 42 / 42 | 546 / 546 |
| ARM64 switch-calls -Oz | 39 / 39 | 450 / 459 |
| Linux x86-64 loop-for | 9 / 9 | 350 / 346 |
| SPARC32 sparc32-slots.o | 15 / 15 | 307 / 310 |
| Darwin ARM64 /bin/ls | 673 / 642 | 3573 / 3548 |

The first six outputs were byte-identical. On /bin/ls, 27 stores now
use their literal directly. Two detached tails moved into cases. Gotos
fell from 44 to 42 and numeric x/w register mentions from 442 to 388.
Printed call counts by name match. One run per build cannot establish
a speedup or runtime equivalence.

Production TypeScript shrank by 117 lines (356 added, 473 removed).
Regression tests grew by 160 lines. Anonymous data without exact
metadata retains its generated name.

### P0 · Centralize AArch64 tail transfers

Arm64Frame owns the common exit checks for restored-frame branches
and direct register shuffles. Require a separate exact callee entry,
full-width copies and no extra effects in each move. Local edges and
incomplete moves stay jumps. On the synthetic wrapper, radius2 proved
the swap into target 0x14 and refuted a duplicated second argument.

### P0 · Recover signed and unsigned select widths

CMP W0,W1 followed by CSEL GT and HI previously rendered the same
64-bit signed comparison. Keep width and ordering in the comparison
fact, including in compact C. Only shift a signed bound to its
predecessor when that value fits. This replaces the mapper's duplicate
relation switch. Regression cases cover GT, HI and INT32_MIN.

### P0 · Prove integer select returns

Check typed same-width conditional returns against AArch64 instructions.
Radius2 proved signed and unsigned 32-bit selects, a signed 64-bit select
and subtraction. Keep mixed-width comparisons inconclusive until the
verifier can model their conversions. The contract plugin checks passed.

### P1 · Share reaching call checks

Call arguments and branch predicates now use one block-local search.
Stop at overlapping writes, unlifted effects and guarded calls. Keep the
argument search budget and each consumer's type and storage checks.
The regression keeps a guarded isatty result as a register read.

### P1 · Respect preserved argument registers

Index call instructions once for both setup cleanups. Prefer the
callee's explicit argument storage and consult its preservation facts
before dropping a folded setup. A guarded call cannot prove a kill.
Focused cleanup, lifting, live-out and join tests passed.

### P2 · Structure exits around a shared select

For resolved closed arms, move a pure select to each fallthrough
and let the existing guard recovery handle the exits. Reject loads,
effectful calls, scoped declarations and alternate entries. On /bin/ls
the comparator choice lost six gotos and retained both priority orders.

### P2 · Simplify Boolean stores

Use the same zero-or-one rule for integer initializers, assignments
and returns in C and C++. Preserve selects in arguments for overloads.
The integer mask tests passed. A separate cset test reproduced a stale
call in both the baseline and this revision.

### P1 · Invalidate stale instruction positions

A call inserted before a previously mapped return left its old index
in the flattened fallback scan. Invalidate positions and cached writes
when the stream length changes. Test single-use unsigned bounds and
genuine two-read predicates separately. Rebuild the index for in-place
edits that leave the instruction count unchanged.

### P2 · Resolve global bases across blocks

Reuse the C address snapshots already supplied for stack accesses.
A full-width reaching constant can resolve an unmasked base at the
actual read. Unknown joins, entry reads and narrower constants stay
unresolved. This removes repeated page-register indexing in /bin/ls.

### P2 · Preserve copied loads in arguments

If a full-width register copy and its source still hold the identical
reaching load, use the source register. This keeps the first strcmp in
/bin/ls on x23, matching the mov at 0x100000d7c and all later checks.
The focused callsite test passed.

### P1 · Decode condition aliases once

Keep ordering and operator in a single table shared by branches and
selects. Dotted ARM aliases and negated x86 spellings retain their
signedness. Sign-only tests cannot stand in for signed ordering.
Condition recovery, cset and return checks passed.

### P0–P2 · Output and cost check

Compared d7761c1 with the eleven implementation commits through 68a30b4
in isolated JS bundles, excluding unrelated concurrent verification work.
Production source changed by +377/−403 lines including the verifier, a
net reduction of 26. The integrated contract plugin checks also passed.

One serial run per bundle with r2 -NNq, color disabled, af and pdq gave
these results. Times include process startup and analysis.

| Input | Lines before → after | Wall time in ms before → after |
| --- | --- | --- |
| ARM64 cpp-templates O0 | 6 → 6 | 445 → 444 |
| ARM64 cpp-templates O2 | 5 → 5 | 434 → 435 |
| ARM64 switch-calls O2 | 42 → 42 | 720 → 717 |
| ARM64 switch-calls Oz | 39 → 39 | 599 → 594 |
| x86-64 loop-for | 9 → 9 | 460 → 460 |
| SPARC32 delay_sparc_call | 15 → 13 | 403 → 403 |
| ARM64 /bin/ls main | 642 → 624 | 4710 → 4767 |

The first five outputs were byte-identical. SPARC lost two redundant o0
assignments and retained one delay_sparc_identity(12) call. Its existing
bare return in an integer function remains unresolved. In ls, gotos fell
from 42 to 36 and numeric W/X register mentions from 388 to 347. Named
global references rose from 120 to 146. Call-name counts were unchanged.
These counts measure output shape. They cannot establish equivalence or
a speedup. Mixed-width select proofs remain outside the checked subset.

### P0 · Gate replay of call results

Use the same call eligibility check for arguments, conditions and returns.
A guarded, already materialized or nonreturning producer cannot become a
fresh unconditional call. The cset and callsite regressions passed.

### P0 · Preserve a forwarded result across a custom epilogue

For a single naked block with an unknown return type and explicit ABI
result storage, keep the call before frame restoration and return the
live register. An intervening alias write prevents forwarding. The
existing SPARC binary now calls delay_sparc_identity(12) once, restores
o7 and sp, then returns o0.

### P0 · Prove mixed-width integer selects

Lower each predicate at its own machine width and scope it with bv32
or bv64 when the return width differs. Radius2 proved both directions
through pdqvd. Keep rejecting missing widths, insufficient parameter
storage and cross-width memory reads. Contract plugin checks passed.

### P1 · Invalidate indexed definitions explicitly

The register reader exposes invalidate for equal-length replacements.
The same operation clears write spans and instruction positions when
length changes. The regression replaces a producer without resizing.

### P1 · Use block boundaries for value recovery

Share a backward traversal for return values, argument calls and
select predicates. Stop on unknown effects and control transfers.
Remove the 20- and 24-instruction cutoffs and redundant flattened
return scan when the mapper has block facts. A copied call result
uses the shared producer lookup. The long-block regression and
call-result checks passed.

### P1 · Resolve arithmetic inputs once

Branches and selects now share the pre-write load and literal lookup.
Check the entire local prefix up to a barrier, including alias and
address writes. Use the same arithmetic reconstruction for subtraction
and other flag producers. Six focused condition and return suites passed.

### P1 · Follow flag producers to real boundaries

Replace the short comparison and cset windows with the shared local
traversal. Require intervening instructions to preserve flags. Stop
replaying a materialized comparison across writes. A 12-NOP gap
preserves the comparison and a call cuts it off.

### P2 · Forward single-use comparator addresses and predicates

Reuse the closed register lifetime walk to forward an adjacent
same-width address copy or pure Boolean mask input. Keep labels,
aliases, open lifetimes and immutable declarations as barriers. C
and C++ use the same zero-or-one check for bitwise operands and
integer stores. Four comparator copies disappear from ls.

### P2 · Recover guarded switch tails

Move a detached region with internal branches into its sole case
when it ends at a loop transfer. Keep all labels with outside entries
in the shared tail. The ls color parser now follows its option case,
removing the jump to 0x100000d74 without duplicating any calls.

### P2 · Keep predicate masks compact in typed C expressions

The first ls comparison exposed a second C rendering path for machine
integer operands. Apply the same predicate simplification there while
retaining the outer width cast. Both typed and untyped mask tests pass.

### P1 · Remove duplicate arithmetic decoding

Stop at the flag writer and decode the expression there. Reuse
the condition operator table for stored sign and zero tests and
map both operands at the producer with scoped cursor restoration.
Remove the redundant second subtraction decoder.

### P0–P2 · Return and condition recovery measurements

Compared isolated JS bundles at e02f539 and 63c6b21 using the same
seven existing binaries and serial r2 commands as the previous check.
Production source changed by +421/−469 lines, a net reduction of 48.
InstructionMapper alone lost 111 net lines.

| Input | Lines before → after | Wall time in ms before → after |
| --- | --- | --- |
| ARM64 cpp-templates O0 | 6 → 6 | 460 → 455 |
| ARM64 cpp-templates O2 | 5 → 5 | 440 → 446 |
| ARM64 switch-calls O2 | 42 → 42 | 726 → 738 |
| ARM64 switch-calls Oz | 39 → 39 | 599 → 606 |
| x86-64 loop-for | 9 → 9 | 459 → 490 |
| SPARC32 delay_sparc_call | 13 → 13 | 406 → 422 |
| ARM64 /bin/ls main | 624 → 615 | 4756 → 4852 |

The first five outputs were byte-identical. SPARC captures the call in
o0 and returns it after restoring the frame. In ls, gotos fell from 36
to 35 and numeric W/X register mentions from 347 to 332. Named globals
and call-name counts were unchanged. The remaining jumps include shared
entries and exits. Keep testing their reachability before moving them.

These are single process timings including startup and analysis. Six
samples were slower and one was faster. Repeated measurements would
be needed to separate a regression from noise. Radius2 proved both
mixed-width directions in the final bundle. The fixture comparisons
measure output shape and do not prove whole-function equivalence.

### P0 · Validate the inputs of a preserved result

Reproduced x0 = x8 followed by a call preserving only x0 and a return
that incorrectly read x8. Check the original inputs at every intervening
call, and keep loads at their original site even when the address register
survives. Snapshot and return recovery share the interval check. A
preserved scalar input remains eligible for forwarding.

### P0 · Stop flag recovery at partial register writes

A shifted byte write reproduced an incorrect wide constant in a flag
input. Use the architecture profile and shared write lookup for both
branches and selects. Treat overlapping views as kills, and require a
complete definition before using a materialized Boolean. The shifted
byte regression and condition suites passed.

### P0 · Keep partially assembled arguments live

Low-byte and shifted-byte patches both require the complete argument
register at the call. Protect the ABI slot before resolving ordinary,
operand-only, conditional and selected writes. Count overlapping reads
when checking whether another consumer shares the result.

### P0 · Honor stores when forwarding argument loads

Reproduced replay of an eight-byte argument load after a four-byte
overlap. Use the existing storage relation for both arithmetic inputs
and call arguments. An adjacent store preserves the load, while a
partial overlap, unknown base or device read keeps the register live.
Check operand-only stores and multi-effect packets as well.

### P1 · Query architecture facts directly

Remove the second register API from CallArgRecovery. Argument recovery
owns argument placement, while the architecture model answers register,
width, overlap and result-bank queries. Structuring, callsite and JNI
consumers use the same model. Focused ABI and return checks passed.

### P1 · Share indexed call and assignment lookups

Register queries now reuse the same cached interval for calls and
assignments. An ordinary definition query still stops at a call.
Use the same local-region check for return, predicate and spill probes.
An operand-only arithmetic write masks the older result.

In a Deno microbenchmark, five alternating timed rounds after warmup
visited 131072 NOPs per round with block checks. Median traversal time
fell from 4.61 to 2.73 ms for 8-instruction regions and from 5.06 to
2.75 ms for 128. This isolates traversal overhead only.

### P2 · Follow single-entry switch tails

Follow jumps exposed by moving a case body, including a final tail
ending in the loop back edge. Remove only an implicit continue from
the remaining tail. Shared labels, indirect entries and nested loop
bindings still limit movement. This removes one jump in /bin/ls.

### P2 · Fold adjacent register expressions

Allow a width-matched absolute address in a select arm and combine
same-width bitwise register operations when the second replaces the
first. Reindex the rewritten assignment to keep earlier reads visible.
The lifetime still closes at an overwrite and stops at control flow.

### P2 · Use prototype evidence for stack names

Apply names after declarations, alongside input-buffer naming. An
auto-named local passed by address can take a pointer parameter's
role when the available direct calls agree. Preserve explicit names,
ambiguous roles, shadowed locals and collisions. Leave types intact.

### P1 · Simplify argument completion and snapshot reads

Check the required ABI prefix directly, including the case where
the caller requests more registers than exist. Read snapshot aliases
through ArchModel and report diagnostics when populating the cache.

### P1 · Reuse register overlap sets

Use read-only overlap sets in register, storage and call queries.
Cache only known register groups on the architecture instance and
invalidate them when the calling convention changes. Clients that
need to mutate an overlap set still receive their own copy.

### P1 · Inspect replay inputs in one AST walk

Observe hardware accesses, calls and possible memory reads during
the existing machine-input walk. Keep hidden call registers and
tuple-target exclusions in the common traversal.

### Value recovery and output measurements

Compare 9005d53 with the twelve recovery, naming and structuring
commits through d5aec27, excluding concurrent changes. Production
TypeScript shrank by 11 lines across 15 files (+487, -498).

Isolated plugin builds with r2 -NNq, af and pdq produced identical
text on ARM64 cpp-templates O0/O2 and switch-calls O2/Oz, x86-64
loop-for and the SPARC delay-slot call. On /bin/ls main, lines fell
from 615 to 611, gotos from 35 to 34 and numbered W/X register
references from 332 to 328. Five stack slots gained names. Call
spelling counts and 146 global references were unchanged. These
counts measure output shape and cannot prove equivalence.

Single-process wall times including startup were 4.75 s for the
baseline and 4.84 s for the final /bin/ls run. The faster local
scan has no demonstrated end-to-end speedup. The size targets
remain open. Further jump reduction needs evidence about shared
entries and fallthrough before moving code across branches.

### Carry call liveness across switch fallthrough

Walk cases backwards so a fallthrough path sees the same call
boundary and live registers as an explicit jump to that body.
A read in the following case keeps the address setup live. A
continue uses the loop header, and the final case starts without
a presumed call. The regression distinguishes x9 from a live base,
an argument and a preserved register.

### Join switch cases at proven entries

Group cases through their existing fallthrough edges. In a closed
numeric dispatch, put each group immediately before its unconditional
destination when the jump matches the first label by address and name.
Leave additional incoming jumps and cycle back edges explicit. Keep
guards, declarations and non-numeric patterns out of this rewrite.

In the isolated /bin/ls comparison, cases 65, 60 and 28 now share a
fallthrough chain. The same stores remain and the two intermediate
labels and jumps disappear.

### Share forward and enclosing exit rewrites

Forward branches and branches to an enclosing continuation now use
the same single-entry check and AST rewrite. Invert only a bare jump.
Keep work in the taken arm and move skipped statements into its else.
An empty skip retains observable evaluation. Exclude Swift pattern
bindings from condition inversion.

### Check incoming edges across enclosing lists

Count direct and indirect destinations across the root of each
structuring pass. Discount internal edges in the proposed region.
Use the address range of the moved statements so a sibling landing
before a distant continuation does not veto an independent guard.

Focused regressions cover parent-list entries and sibling landings.
The isolated /bin/ls comparison fell from 611 to 607 lines and
34 to 32 gotos. Numbered register references stayed at 328 and
call spelling counts were unchanged.

### Recheck guards exposed by dispatch recovery

A detached case can place a second test immediately after a guard
with the same exit. Combine them in evaluation order after proving
that only the removed edge entered the second test. Keep the first
jump so the pending tail lookup sees the new single predecessor.
On /bin/ls the null check still short-circuits the strcmp calls.
The shared store stays single and two gotos disappear.

### Recover nested branches with a shared continuation

Use resolved label names and addresses to pair a jump from the
taken arm with the fallthrough path's jump to the common exit.
The exit can follow the enclosing if. Retain interior labels until
nested arms are visited, and check the two physical spans separately
so a sibling block between them cannot hide a valid inner branch.

Reject outside entries, missing transfers, declarations and exception
regions. A regression checks both direct and indirect entries and
verifies that the original calls remain in their respective arms
with one shared continuation.

### Require exact fallthrough ownership

Select setup and rotated loops used to compare just the nearest
address. Two statements at that address could make a real transfer
look redundant. Both now share ordinary fallthrough's indexed
statement and list identity check. Preserve ambiguous targets and
loop jumps that bypass initialization.

### Resolve return-tail continuations during landing indexing

Record the statement following each if-arm while indexing its
parent. Return recovery can now walk outward without a tree search
per enclosing arm. Reuse the same address ownership data to retain
labels for jumps that are themselves targeted. Stop at loops and
honor the managed-code option that disables arm continuation.

### Nested exit recovery measurements

Compare the previous 607-line /bin/ls snapshot with the same
isolated build plus 0645461, cf178b0, 8b6226d and ed9d2eb. The
result has 600 lines, 28 gotos (down from 32) and 18 labels (down
from 21). Every remaining goto has exactly one matching label.
Call spelling counts, 146 global references and 328 numbered W/X
register references stayed constant. Those checks describe the
output and do not establish semantic equivalence. Production
TypeScript changed by +187/-191 across the two synthesizers.

### P0 · Prove overwrites across branches and calls

Intersect the registers definitely overwritten on both paths of an
if. The missing arm of a one-sided if inherits its continuation.
Retain overlapping reads, including those in the condition. A known
direct call can carry an existing overwrite proof backwards only
for registers outside its explicit and implicit inputs. Unknown
control flow, nested effects and unresolved calls stop the proof.

On /bin/ls main this removes the redundant w10 bitwise expression
and one x8 address assignment. The output falls from 600 to 598
lines. Focused AST and prologue tests cover both positive and
negative cases.

### P1 · Share machine input counts and preserve spill widths

Count explicit and hidden machine reads once per occurrence.
Collect writes during the same traversal for spill recovery.
Do not collapse a register spill through a narrower view, a label,
a volatile slot across a call, or a write overlapping the saved
source. A shifted-byte regression reproduced an incorrect restore
before this change. An independent source still folds.

### P1 · Share register coverage and statement successors

Both live and dead sets use one rule for the views killed by a
write. Record statement edges and jump targets during the same
backwards traversal. Resolve gaps lazily, preserving the first
statement at duplicate addresses. Statement reduction now reads
each retained assignment once for both liveness sets.

### P2 · Name repeated native pointer reads within one register lifetime

Name full-width copies of typed global pointers in callee-saved registers
only for repeated reads in the same statement list. Stop at alternate
entries, overlapping writes and calls without preservation evidence.
Keep the machine assignment for exits to shared tails. Hoist bare
declarations for C++ and label boundaries while evaluating the pointer
on the original path. In ls this separates optarg from later optind uses.

### P2 · Fold adjacent bitwise updates into low-bit tests

When the next assignment rewrites the same register and reads it once
through an explicit low-bit mask in a condition, forward the bitwise
result. Truncation cannot change bit zero. Keep the matching-width
requirement for unmasked bitwise consumers.

### P2 · Count pointer reads while checking statement boundaries

Drop the candidate map and combine the three per-statement scans for
barriers, writes and reads. Count only complete statements before a stop.
The isolated /bin/ls main output was byte-identical after this cleanup.

Compared with e9f78a9 on the same binary, output went from 600 to 599
lines and numeric W/X references from 328 to 309. The call histogram,
28 gotos and 18 labels matched, with no dangling targets. Single runs
took 4.74 and 4.80 seconds, insufficient for a speed claim. Production
code grew by 115 lines overall, mainly for pointer naming. The size
and output reduction goals remain open.

### C++ · Preserve exception arguments across outlined helpers

Resolve the ARM64 immediate and direct tail jump before argument recovery.
Keep unknown helpers intact and report incomplete scalar throws instead of
inventing an exception value. Recompiled all nine functions from the existing
optimized throw binary and passed the original type, value and message driver.

### Swift · Preserve the high word of an unsigned product

Match the two unsigned 128-bit operations from ESIL L* in the AST and
render Swift's multipliedFullWidth(by:).high. Leave ordinary wrapping
products alone. Recompiled an optimized UInt64 division by 3600 and
checked eight values from zero to UInt64.max.

### ARM64 · Keep Swift floating parameters in the floating-point domain

Accept Swift Double and Float in the existing parameter width check.
An optimized Double-to-Int overload now converts the parameter directly
instead of treating its floating value as an integer bit pattern. Apply
the same evidence to comparisons with annotated floating constants.

### Swift · Bind proven scalar tail returns to the destination overload

For an already recovered direct return, match the terminal ARM64 branch,
unique target, module, result and parameter before spelling Int or UInt.
The optimized Double example now returns display(Int(arg1)) or
display(Int(0)). A missing call, ambiguous symbol or internal edge stays
untouched. This does not resolve the example's earlier FP guard flags.

### Rust · Recover checked products after a slice bounds check

Match both exits, the indexed load, the widened multiply and high-bit
test against the linked ARM64 signature. Preserve the distinction between
Some(0) and None. Recompiled the recovered function and checked six cases.
A changed mask, branch, payload or intervening store rejects the rewrite.

### Shared literal rendering · Name exact integer limits

IntegerLimits matches signed minima, signed maxima and unsigned maxima
without changing AST values. Each backend can ask after selecting a
source type. Keep addresses, explicit integer formats, packed literals,
rounded numbers and ordinary unsigned zero out of the matcher. Reuse
C's existing distinction between radare2 and standard headers. Swift,
Rust, Go, C#, Java, Kotlin and Vala use their native spellings. Go imports
math on demand. Leave other literals numeric when the target has no
appropriate fixed-width constant.

### Go · Follow mapassign through integer writes

Check the key, map descriptor, saved value slot and final store together.
An increment must read and write the same returned element. The existing
wrapper matcher accepts only complete operations. Loop bodies and values
requiring write barriers remain open. Recompiled four recovered ARM64
wrappers and checked repeated, empty and embedded-NUL keys, negative
values and the nil-map panic. Checked amd64 with instruction fixtures.

### Typed integer returns · Resolve shared machine constants per signature

Apply the existing exact integer conversion at a declared result with
explicit signedness. Swift integer signatures now carry that evidence.
An optimized sample shared one address between UInt64.max and Int64(-1).
Keep the input constant unchanged for other signatures. Recompiled and
executed UInt64.max, Int64.min and Int32.max from recovered Swift.
Checked standard-header UINT64_MAX and radare2 UT64_MAX at C call sites.

### ARM64 · Recover ordered floating conditional comparisons

Track intervening writes through flag-preserving setup for FCCMP.
Decode the MI consumer from N and reject inversions that would change
the result for unordered inputs. Use the consumer's FP width to decode
propagated register bits. The optimized Swift guard now reads arg1 > 0
and arg1 < 3600 instead of referring to an unbound negative flag.

### Liveness · Keep terminal traps without retaining unrelated writes

The unread register sweep can account for a terminal control trap with
an explicit operand list and no clobbers. Its arguments remain live.
Keep the existing barrier for resuming effects and unknown clobbers.
The Swift conversion sample loses the out-of-range scratch initializer.

### Swift · Read floating exponent bits through bitPattern

Reuse the ARM floating representation intrinsic for a logical shift
of the integer view of a floating parameter. Keep numeric conversions
distinct. Spell large integral Double constants as floating literals.
Recompiled the recovered Double overload with the Int overload and
checked 12 cases including NaN, infinities, signed zero and both bounds.

### Go · Recover map increments over string slices

Reuse the descriptor, ABI target, element store and comma-ok recovery.
Prove a complete ARM64 range loop with both exits, exact stack homes,
the string stride and restored map. Recompiled both optimized examples.
Checked empty input, repeated keys, embedded NUL, missing versus stored
zero and the nil-map panic. Reject extra stores or mismatched calls,
edges, stride, key homes or descriptors. Other loop shapes stay explicit.

### Effects · Treat floating representation conversions as pure

Mark ESIL F2D and D2F as pure intrinsics until floating recovery consumes
them. Their operands still contribute effects. The normal unread-register
sweep now drops the redundant x0 conversion from the Swift overload.
All 12 execution cases pass without compiler warnings.

### Go · Share map and channel results

Build declarations in source order. A range loop with a final lookup now
uses the ordinary lookup path. Select and straight-line operations share
the same construction of tuple assignments and returns. Recovered output
matched the 16-function channel fixture ignoring whitespace and the ARM64
range and lookup sample byte for byte.

### ARM64 · Prove unreachable floating conversion traps

With dead-code elimination enabled, reuse the VFP walk after decoding
constants. A strict interval on one Double parameter with a nonnegative
lower bound and finite upper bound excludes NaN, infinities and negative
zero. The sign and exponent together are then at most 2046. Drop only
consecutive leading trap checks contradicted by that interval. Stop on
any other statement. Keep inclusive lower bounds conservative because
-0.0 compares equal to zero and carries the sign bit.

The optimized standalone Swift display overload lost three nested traps.
Recompiled output passed 12 inputs including both endpoints, a subnormal,
signed zero, infinities and NaN.

### Go · Respect target widths in type metadata

Use the descriptor byte size for pointers, int, uint and uintptr when
building analysis types. Checked both four-byte and eight-byte descriptors.
This change concerns type recovery only. Register layout still depends
on the target ABI.

### Integer returns · Convert before choosing a limit name

Declared integer results can carry signedness in their type spelling.
Use the same AST integer conversion for these returns, arguments, casts
and Go's fixed-width coercions. Render the converted value once so Go
only imports math when a limit survives conversion. Checked a shared -1
under signed and unsigned declarations in Rust, C++ and Go, plus a Go
uint8 maximum widened to uint64 without an unused import.

### Typed literals · Decode boolean bits once

Use booleanValue for canonical 0 and 1 in Number and BigInt form. Keep
strings, addresses and annotated literals out of the matcher. The caller
must establish boolean context. Rust now uses its ordinary coercion path
for boolean returns. Checked typed and untyped returns in Go, Rust and
Swift, including the Go 0n case that previously produced true.

### Typed literals · Distinguish nulls from integer zero

Use the destination type to interpret zero at storage and return sites.
C and C++ use NULL and nullptr. Preserve explicit pointer types outside
those contexts, including overload-sensitive C++ calls. Rust chooses
null or null_mut from raw pointer mutability. Swift only accepts nil for
optional pointer results and preserves Bool?'s separate spare value.
Go keeps a concrete typed nil when boxing it into an interface. Tests
cover plain and cast zero, BigInt, integer results and typed Go nils.

### Boolean selections · Keep the original condition

Match opposite canonical bits in the AST. At a boolean destination
render the condition once using the language's truth test. Negate the
whole test for 0 : 1 so an unordered floating comparison remains correct.
Do not collapse equal arms, other integers or an inverse selection at an
integer destination. Vala consumes the same match before rendering its
boolean AST. The integer predicate helper retains its narrower contract.

### Kotlin · Preserve DEX reference identity

Track unwritten reference parameters during the existing slot scan.
Recover raw equality and inequality before rewriting Intrinsics.areEqual.
Point.equals must start with this === other so its guard cannot recursively
invoke equals. Keep structural equality on the two integer fields.

### DEX · Separate catch bindings from recycled registers

Give each handler a scoped exception binding. Redirect reads through
the first definition of its register, including the right side of that
write. Later reads use the new value. The Java and Kotlin safeDiv
fixtures now log the exception and return a distinct integer result.

### Java · Execute recovered handlers

The opt-in java-runtime target consumes fresh integration output and
checks the return value, caught type, logging count and exactly one
cleanup call per invocation. Both division paths passed on the JDK.

### Kotlin · Execute recovered equality and cleanup

The opt-in kotlin-runtime target runs the emitted Point.equals against
identical, equal, unequal, null and unrelated values. Also execute safeDiv
on both paths. The combined jvm-runtime target passed for both languages.

### Go · Reuse byte slices inside clear and copy

Restore a byte slice from its own data and length projections inside
clear and copy. Keep unsafe.Slice when capacity is observable or the
source, element width or word order differs. Recovered wipe now uses
clear(b). Running the aggregate driver against fresh output matched the
existing native binary including spare capacity and nil input.

### Rust · Compose checked arithmetic after a slice lookup

On ARM64, require a common None exit from the bounds check and the
intermediate overflow check. Validate the carried register and both
result words before emitting get(i)?.checked_add(k)?.checked_mul(k)
or the reverse order. Also handle checked subtraction. Four recovered
functions from a separate optimized sample passed 140 comparisons with
Rust Option operations. This remains a closed region with no other effects.

### C++ · Preserve shared exception regions across calls

Accept straight-line chains of protected integer calls only while the
landing pad sees the same saved state. Adjacent ranges must agree on every
handler and selector. Retain unused call results as statements. Recompiled
an optimized standalone pair of wrappers and compared all 12 executions
including throws from either call. Destructor-bearing paths remain explicit.

### Swift · Keep unsigned optional aggregates intact

Reuse the architecture condition facts to distinguish signed and
unsigned guards. Reuse boolean selection polarity when assembling a
direct optional result, including reversed tags. A standalone optimized
UInt comparison previously dropped the second tuple field and optional
tag. Recompiled the recovered pair and tested seven inputs including the
boundary, the high bit and UInt.max. Unproved shared thunks stay explicit.

### C++ · Recover automatic lifetimes from matching cleanup paths

For an ARM64 integer wrapper, require complete-object constructor and
destructor symbols, distinct local slots, a matching frame restore and
a cleanup pad for each live prefix. Reconstruct local objects only when
the normal path destroys all of them in reverse order and each unwind
path destroys exactly the objects already constructed. Keep arbitrary
cleanup explicit. Rebuilt the new two-guard fixture at -O0 and -O2.
Both event traces matched, including failure of either constructor.

### Rust · Recover Option guards within larger functions

Use linked parameter types and stable local bindings to turn a zero
test of a thin optional integer reference or NonZero integer into
is_none or is_some. This runs independently of whole-function recognition
and leaves the guarded statements in place. Keep ordinary Option payloads,
wide references, shadowed or overwritten slots and unknown types explicit.

### Rust · Match direct calls to linked source names

In the non-leaf value walk, remove a linker underscore only when the
call target's own source signature confirms the exact remaining name.
An optimized sample now compiles with its original audit symbol. The
None path skipped the call and Some(&0) executed it exactly once.

### Rust and Swift · Preserve modular arithmetic on recompilation

Use the same decision for explicit wrapping and machine overflow facts.
Rust now respects recompile mode for wrapping_add, wrapping_sub and
wrapping_mul. Keep casts grouped where precedence requires it. A guarded
Rust call previously panicked on signed overflow. Recompiled its recovered
body with warnings denied and overflow checks enabled. The boundary cases,
None and the exact callback count passed.

### Rust · Separate a NonZero input from a recycled result slot

Split a weak register local only when the absent path returns the exact
zero representation and the present path replaces it without reading it.
Keep the call on its original path. The optimized guard sample recompiled
with warnings denied and overflow checks enabled. None returned zero and
Some executed the callback once per input.

### Go · Slice allocation and bounds

ARM64 wrappers recover make with optional capacity from the element descriptor
and length and capacity reloads. A checked prefix slice needs an unsigned
capacity comparison and a bounds panic exit. Recompiled Go probes verified
nil, aliasing through spare capacity, zero lengths and invalid bounds.

### Go · Single byte append

Check the in-place branch and the growth path together. Both must reach
the same byte store at the old length. Verify the element descriptor and
byte spill across growslice. A recompiled probe checked nil, reuse and growth.

### C++ · Object lifetime across rethrow

Keep guards outside a protected call when a catch-all immediately rethrows.
Check the cleanup for end-catch, the terminate edge and reverse destruction
before resuming the saved exception. Compare normal and exceptional traces
with the original, including a failed constructor.

### Swift · Shared register-only leaves

Interpret a verified ARM64 tail branch using the caller's own source layout.
Read at most 24 contiguous instructions and reject calls, shifts and unknown
operations. Reuse register transfer and aggregate assembly. A compiled optional
tuple probe preserved UInt64.max and Int.min through a shared signed leaf.

### JavaScript · Boolean returns

Use the shared canonical bit and conditional selection rules for explicitly
boolean results. Apply JavaScript truth conversion once because logical
operators can return operands. Dynamic results retain their original values.

### C#, Dart and JavaScript · Executable renderer checks

Run `make -C test managed-runtime` or the individual csharp-runtime,
dart-runtime and javascript-runtime targets with mcs/Mono, Dart and Node.
Render the same typed AST and check both boundaries and signed extremes.
Use strict equality in JavaScript. These checks cover source generation
independently of binary lifting and stay outside the default suite.

### ABI · Reassemble values by shared source identity

Use the same word projection for Go headers and Swift optional getters.
Go can recover a prefix slice wherever aggregate assembly sees the original
data and capacity together. Mixed sources retain explicit construction even
when both inputs have the same printed name.

### ABI · Track private stack words across calls

Go allocations and C++ exception paths share aligned, bounded spill and
reload semantics. Partial stores invalidate wider views. Check Go length and
capacity before the runtime call, discard volatile registers and prove all
three return words independently. Spill and reload order can now vary.

### Go · Resolve branch arms by CFG identity

Use verified jump and fallthrough edges across map loops, channel selects
and slice guards. Recognize append for word integers as well as bytes only
when the spill, reload and indexed store agree with the element width.

### Go · Checked slice windows

Follow the chain of unsigned bounds checks and require every failure to
reach panicBounds. Verify both the adjusted pointer and the resulting capacity.
Optimized ARM64 probes matched 392 byte slice cases. Compare append growth
with identical inlining settings, since the compiler can choose a different
initial capacity for an inlined append to nil.

### Rust · Preserve Result payload propagation

Use one propagation expression for both method results and bare inputs.
Recognize same-width Result operations only when the error path selects
the arithmetic identity and preserves the discriminant. Recompiled probes
checked signed addition and unsigned multiplication at both extremes.

### JavaScript · Execute recovered Hermes bytecode

Run make -C test hermes-runtime with Node and both Hermes plugins.
Use fresh pdql output and the original source. Check one evaluation, strict
receiver identity and argument values including NaN and signed zero.

### Kotlin · Use the common coalescing operator

Represent Elvis expressions as BinaryOperator.Coalesce. Keep receiver
evidence in Kotlin recovery and preserve expected types for fallback
literals. The renderer no longer treats a synthetic call as an operator.

### Swift · Conditional access to optional fields

Bind optional fields by ABI storage, including signatures that omit unused
payload registers. A single guarded scalar field uses safe access and the
shared coalescing operator. Preserve the guard for arithmetic over multiple
fields. Compiled tuple and struct probes covered nil and signed limits.

### Quality · Measure existing roundtrips

ROUNDTRIP_METRICS=1 records per-program build and behavioral outcomes,
r2 elapsed time and review indicators alongside tracked production line
counts. Include failures before stopping. Compare matched hosts and inputs.
Five Go programs passed ten rebuilt runs on Darwin ARM64.

### Go · Differential slice coverage

GO_ROUNDTRIP=slices limits the Go roundtrip to checked windows, explicit
capacity and append on Darwin ARM64. Compare panic behavior, nil identity
and writes through the backing array across optimized and debug rebuilds.

### Go · Distinguish slice syntax from user calls

Only emit slice syntax for a marked semantic operation. Keep ordinary
calls intact even when their name matches the internal spelling. Share the
final length application across reconstructed and existing backing slices.
Skip frame decoding for signatures outside the supported families.

### C++ · Rethrow into an enclosing catch-all

For a typed catch that immediately rethrows, require the same outer
begin-catch instruction as the unmatched path and track the exception
through end-catch. Rebuild nested regions only after both paths agree.
Debug and optimized ARM64 probes matched normal, int and double throws.

### JVM · Share loop liveness without renderer callbacks

Move first-access and dead-after checks out of Kotlin into JVM semantics.
Build parent information only when a query leaves a nested statement list.
Keep a value live across a try boundary when a handler or finally could read
it. Both range and iterator recognition now use the same query directly.

### Loops · Preserve header work and conditional latch updates

A complete initializer and update do not prove a counted loop. Keep the
update in the body if an edge bypasses it and evaluate a computed header
before the test. A DEX iterator that counts non-null entries now handles
empty lists, nulls and numeric zero in recompiled Java.

### Java and Kotlin · Share collection iteration

Resolve standard iterator signatures and preserve eager evaluation order.
Allow a separate counter initializer. Keep casts inside the loop and carry
the element reference type into null checks. Fresh DEX output compiled and
ran in both languages with nulls, numeric zero and an empty collection.

### C# · Recompile actual CLR methods

Run make -C test csharp-binary with mcs and Mono. Resolve three methods
by symbol in a fresh optimized assembly, recompile the emitted methods
unchanged and compare outputs for six inputs including signed extremes.

### Dart · ARM64 Boolean singleton selection

Fold the paired true and false addresses relative to the Dart null register
before type inference. Require a Boolean condition, both known offsets and
no write to x22 or w22. A fresh AOT comparison now returns bool directly.

### Dart · ARM64 AOT binary roundtrip

Run make -C test dart-binary with a symbolized Darwin ARM64 Dart SDK.
Compile and execute both original and recovered snapshots with the same
driver. Check addition, subtraction and Boolean results on six inputs,
including the 64-bit limits. Use a temporary Dart home.

### Export · Read-only default

Ordinary commands require explicit consent to write metadata. Preview uses
the existing pdq** path. Safe uses the gap-filling analysis writer. Force
retains legacy true behavior. Script consent remains independent.
Persistent provenance for forced replacements remains open.

### Constants · Overlapping writes

Keep the existing exact block-local pass enabled. Invalidate overlapping
registers on ordinary writes and exclude floating and mismatched-width
assignments. Substitute before folding so nested uses do not depend on
unrelated rewrites. A modular reference checks 1,800 boundary cases.

### Go · Conditional append in a range loop

Share the one-element growslice proof with the standalone append case.
On arm64 verify both loop updates, runtime descriptors, spills and the
fresh allocation before emitting a positive integer filter. Other loop
layouts still use normal lifting. The slices roundtrip compares capacity,
nil, values and input independence in optimized and unoptimized builds.

### Memory · Partial stack overwrites

A stack read can skip disjoint stores and extract bytes from a covering
store. Stop on partial overlap, unknown width, unresolved frame identity
or opaque and conditional effects. Preserve captured stores of unknown
size. Halfword probes cover both boundaries and interior overlaps.

### Facts · Multiple operations at one address

Keep the transfer snapshot and index earlier operations by object
identity within each analysis. Calls, returns, local addresses, Go, Rust,
Solana and analysis export can now distinguish two writes and a call at
the same PC. Address-only consumers see the state at the final transfer.
No SSA numbering or global counters are needed for this lookup.

### Rust · Preserve errors across arithmetic chains

Optimized arm64 probes use a final select for multiply-add and increment,
or a neutral operand for subtraction. Recover wrapping operations only
with an unchanged tag, error payload and matching integer types. Reversed
selects and incomplete source prototypes retain generic output.

### C++ · Early exit through shared cleanup

Allow a verified zero test between construction and the protected call
when both return values reach one destructor sequence. Compare the
rebuilt program's event log with the original for three functions and
five inputs, including both constructor failures and a throwing call.

### Swift · Ordered payload predicates

Follow the branch and final select of two Int-to-Bool guards on one
saved payload. Require a balanced frame, unambiguous calls and one common
return. Rebuild pick and compare values and predicate logs for nil,
integer extremes, first success, second success and both failures.

### JVM · Liveness through exceptional exits

Share first-access scanning between iterator recovery and Kotlin boolean
folding. A local return or overwriting call cannot prove a value dead
inside an enclosing protected region. Treat unresolved gotos conservatively.
Java and Kotlin checks cover a finally reader on both exits.

### Effects · Memory across calls

Reaching definitions and memory lifting now use one proof of memory
preservation. Unknown calls, system effects and kernel transitions retire
nested loads and outgoing stack values. Verified leaves still require
stable base and index registers. Explicit result words take precedence
over a preservation list. This may lose private spills until escape
analysis can prove them safe.

### Constants · One forward traversal

Combine substitution and folding in one bottom-up walk per expression.
Use the shared write visitor for invalidation. Do not substitute current
values into frozen reads or parallel and ordered packet effects. No block
fixed point is needed because the local environment starts empty.

### Storage · Profile-defined frame coordinates

Resolve aliases to the active profile's stack and frame registers.
Outgoing argument scans stop on operand-only and direct SP writes,
unlifted instructions and undecodable stores. Both call-site recovery
paths use the same barrier.

### Control flow · Switch exit coverage

Reject missing explicit defaults, conflicting entry guards and dispatch
edges omitted by the proposed switch, even with a common tail. Use the
terminal instruction and its resolved target for explicit jump edges.
A matching shared continuation still structures normally.

### CIL · Stack values at a shared return

For a complete four-block expression diamond, select the incoming stack
value under the original branch predicate. Reject stack underflow, stores,
prefixes affecting memory and exception regions. Method metadata types
argument reads so reference guards compare with null. Mono recompilation
covers instance field writes, arithmetic and a guarded read on null and
non-null receivers.

### Hermes · Executable constructors

When a matching prototype read and result selection surround new and
the receiver temporary has no other use, emit the constructor once.
The real HBC runtime check now exercises new.target, primitive and
object returns, identity, argument values and invocation counts in Node.

### IL2CPP · Native scalar parameter storage

Share independent ARM64 floating and integer bank allocation with JNI.
Use r2unity Method signatures for float and double return locations.
Preserve by-ref arguments in the integer bank and stop assigning native
locations after an unknown value type. A native probe exposed a remaining
full-width mask on floating conditional selects.

### ARM64 · Float selects with integer register masks

A complete 32-bit mask on two scalar float alternatives describes the
register write. Drop it even when its address was symbolized. Partial
masks remain. Verified nested selects against UnityEngine.Mathf ARM64
methods with r2unity metadata.

### IL2CPP · Native Unity execution check

The optional il2cpp-binary target obtains six Mathf overloads from
r2unity, resolves addresses in the supplied build and recompiles recovered
C# with warnings as errors. Mono compares the output to independent
expressions, including bitwise float results. Verified against the local
ARM64 MiniMetro UnityFramework with v31 metadata. Field names still need
independent offset evidence.

### Dart · Nullable integer returns

Recognize a guarded signed shift and boxed integer load using the shared
Smi recovery. A weak ARM64 parameter becomes int? when both paths prove
the payload type. A null test by itself supports Object?. Use shared AST
reads and writes in the boxing pass. AOT testing checks null, small
integers and values outside the Smi range.

### Export · Avoid promoting our own signatures

Record typed exports in the active binary context. Mark matching host
names, signatures and local types as inferred after cache refresh. Preserve
independent source prototypes. A changed value no longer matches. No
durable lock or origin is assumed across sessions.

### Go · Recover the filter predicate from the skip edge

Decode signed comparisons, zero branches and sign-bit tests only inside
the verified append loop. The slice roundtrip compares positive, below-seven,
nonzero and negative filters in default and unoptimized builds.

### C# · Check both execution paths

The same six native IL2CPP checks passed on Temple Run's ARM64
UnityFramework. Set IL2CPP_BINARY to the binary beside its metadata and
R2UNITY_PLUGIN to the core plugin for `make -C test il2cpp-binary`.
The separate CIL test checks that a false boolean guard skips a null
receiver and that the true arm reads the field.

### P0 · Partial graphs at joins

An incoming edge from outside the analyzed graph contributes unknown
memory and register values. Only pending predecessors inside the graph
can wait for a later iteration. A partial diamond regression covers this
distinction.

### P1 · Invalidate snapshots for replaced operations

A replacement with identical address and opcode must be analyzed before
it can supply a value. Operation queries check the original instruction
object. Legacy address maps still support callers without operation data.

### Priority after the native language checks

1. Track stack addresses that escape through arguments, stores or aliases.
   Preserve a private spill across an unknown call only with proof. Pair
   every positive case with an escaped slot and a partial overwrite.
2. Share width and overlap checks between incoming call arguments, result
   registers and memory lifting. Exercise mixed register banks and multiword
   results before expanding whole-function recognizers.
3. For IL2CPP, join field metadata with a verified offset and declaring
   type for the exact build. Test two layouts and a missing-offset case.
   Preserve the raw load when that evidence is absent.

Keep SSA experimental under the criteria in [the trial](value-trial.md).
A local operation identity fixes same-address collisions independently
of how values at joins will eventually be represented.

### P0 · Private entry-frame spills

On ARM64, a fresh SP allocation can protect fixed spills through the first
direct call with unknown memory behavior. Require a register-only exact
signature, no stack address materialization and a straight-line prefix.
Reaching definitions keep constants. Memory lifting also checks source
register preservation. Escapes, partial overwrites, inferred signatures,
stack arguments and out-of-frame references have negative tests.

### P1 · Fixed storage eligibility

Memory lifting, spill protection and reaching definitions share the same
base-relative storage check. Even absolute address zero is distinct from
a stack argument at displacement zero.

### IL2CPP · Native instance fields from explicit layouts

For a r2unity instance signature such as System.String.get_Length(this;):int,
provide an exact layout named `il2cpp_System_String` in the current binary's
r2 type database. Check offsets and sizes in `tsj`, including object headers.
Only simple alphanumeric name components are supported. The shared typed
memory pass checks the receiver, displacement, access width and uniqueness.
An explicit test layout at byte 16 changed Mini Metro's getter from
`Load((this + 16))` to `this._stringLength`. The test supplied that name.
The plugin does not supply offsets, so bare metadata cannot justify it.
Two layout variants and six rejection cases exercise the C# path.

### Go · Narrow stack retry spills

The ARM64 morestack retry can save a narrow argument and restore it
with sign extension. Match the width, register number and stack slot
across the call. Keep the retry visible on mismatches.

### Go · Reuse the append growth region

Check the shared fast edge, growth fallback, runtime target and element
descriptor once. The filter and standalone append callers verify their own
save, reload and continuation code. The slice roundtrip now covers 16-bit
unsigned and 32-bit signed elements, including growth and reused capacity.
Both default and unoptimized builds produced matching output.

### P0 · Require the lifted allocation

Verify the actual 64-bit SP subtraction and reject incomplete lifts,
extra allocation effects and unexpected writes on the call. A reduced
ARM64 capture through IRBuilder retained the 32-byte frame proof.
The missing-allocation regression rejects forwarding in both consumers.

### Dart · Index r2flutter functions and stubs together

The Dart 3.12 AOT probe returned names without signatures. Keep both
forms from a single function dump, reject conflicting aliases and preserve
the signature-only API for existing clients. A named stub can prove a
runtime edge even when argument metadata is absent.

### Dart · Prove stack overflow continuations before structuring

For an ARM64 entry check at thread offset 56 or 72 require a private
slow edge, a r2flutter overflow stub and a branch to the fast continuation.
The macOS hello.aot main and print routines now each emit the continuation
once. Keep application calls and shared blocks.

### Dart · ARM64 register arguments from the ObjectPool

A direct call immediately after an R1 pool load can use a resolved string
when its single parameter accepts one. Attach the literal to the IR call
before register cleanup. Reject conflicting slot offsets and absent names.
The hello.aot print helper now emits `printToConsole('Hello, Dart!')`.

### Dart · Merge source signatures without rebinding arguments

Move type and parameter selection into DartTypes. Keep names used in the
body, split nested generics at top-level commas only and never invent a
formal named this. The hello fixture has a dynamic closure parameter in
r2flutter even though the original source declares no parameters. Treat
the plugin arity as a hint and retain referenced ABI parameters.

### Dart · Recompile the macOS r2flutter hello fixture

Set R2FLUTTER_PLUGIN to a compatible core_flutter plugin and
DART_HELLO_AOT to r2flutter's test/bins/macos/hello/hello.aot.
Run `make -C test flutter-binary dart-binary`. The first check executes
the recovered main and print together with a console adapter and expects
one greeting. The second compares fresh arithmetic and nullable methods
against their originals. Neither check installs the plugin.

### Dart · Require a named overflow stub in the AST fallback

An application can read a thread field at the same displacement and
branch to its own call. Keep both branch polarities unless the call is a
known overflow stub with trivial arguments. Check out-of-line label users
and the return edge before removing either end.

### Dart · Resolve pool reads without rewriting stores

Use the common expression walker and dereference helper for absolute
pool slots. Preserve write destinations, address-taking, casts and device
accesses. A load and store at the same address require just one lookup.

### Calls · Materialize a repeated register argument once

An implicit return argument and a copy in another ABI slot can both
read the same result. Keep its producer as an assignment and reference
the register twice. The Android Dart fixture exposed this independently
of its incorrect C argument bank.

### Dart · Bound r2flutter field facts to unique methods

Cache the class table lazily per binary. Reject shared entries even
when the function table reports a single name. Require a matching owner,
a non-static, non-late field and an aligned in-bounds offset measured in
the snapshot's compressed word size. The Android first fixture shares
several getter bodies across unrelated classes.

### Dart · Distinguish receiver and result registers

Recognize a verified StringBase getter receiving a pool constant through
R1, including a frame spill of R0. A matched two-register constructor setup
uses R1 and R2. Keep the explicit null input and avoid adding R0 as a third
argument. The first Android sample now emits the console call separately
and each codeUnits call once.

### Dart · Share compressed pointer recognition

Use one semantic check for array folding and expression rendering.
Require a full x28 shifted by exactly 32, allow either addend order and
retain other shifts as arithmetic. Previously array folding ignored the
shift amount and could silently delete a calculation.

### Dart · Validate tagged field loads against class layouts

For a single-return implicit getter check the full owner and field identity,
receiver location, tagged displacement, access width and decompression.
Android first (8-byte slots) recovered ExternalBuffer.end. Android w0rdle
(4-byte slots) recovered TextSpan.onExit and PointerEvent.obscured. Keep
the original load for shared entry points and layout mismatches.

### Dart · Keep shared getter aliases out of signatures

The Android class table and function table can disagree. A Closure getter
was labeled with a SocketControlMessage receiver. Require the exact owner
and method on non-static getter signatures before exposing the metadata.
The shared body keeps its underlying load.

### Dart · Execute getters from two Android snapshots

Set R2FLUTTER_BINS to r2flutter's test/bins directory in addition to
the hello target variables. The flutter-binary target resolves getter
addresses from each class table and runs the recovered bodies with small
Dart stand-ins. Verify that both slot widths return the exact field object.
The check does not execute the Android applications.

### Dart · Typed list factories

Use the class library and constructor identity together with the recovered
R1/R2 argument pair. Android first now prints Uint8List.fromList(values)
without the VM null type vector. Preserve application lookalikes.

### Dart · SDK result types

Recover literal String.codeUnits as List<int> and carry SDK result types
through stable local copies. Android first reuses both factory destinations,
so those declarations use Object? and do not constrain later writes.

### Dart · Receiver fields beyond getters

Share validated slot offsets across methods. Restrict ordinary reads to
Dart 3.4 instance methods with a receiver-only signature and verified R1.
Android first handleWhenComplete now reads callback. RootZone.run still
loses its outgoing stack arguments. Shared getter 0x768b8 remains raw.

### Swift · Optional tags at shared exits

Reuse the first operation's reaching definition for the ARM64 x1 tag.
Local writes still take precedence. An unknown exit cancels the rewrite.
A diamond with two equal tags now returns nil. Disagreeing or missing
definitions and a call before return retain the original output.

### Callables · Query by operation position

Pass the call index from CallSiteAnalyzer into both ABI adapters. Native
block loads reuse their own position, and Swift code, context and argument
queries share the call position. This removes a whole-function indexOf
per register on the production path. Register provenance still needs a
bounded definition walk.

### AOT · Track the producer before hiding ABI operands

See [call and return experiments](astrfc.md#aot-recovery-at-calls-and-returns).
Start with private stack words whose saved operands have since changed.
Compare operation snapshots with producer identity on identical IR. Keep
callable recovery independent of opt-in expansion and require evidence
for hidden arguments before rewriting a call.

### Function origin · Boundaries for AOT analysis

Read app, lib, sys and rt from existing radare2 function records. Missing
or unk labels keep the previous output. Preserve known origins in function
facts, source notes and pdqj. Both JS and CFabric read the same metadata.
Use aflo app or aflo unk for triage. No label changes purity or inlining.

### Declaring modules and objects

Carry the optional module and object fields from afij and aflj through
function facts and pdqj. Keep the original module identity even when its
origin is unk. An object identifies a declaring type, not a receiver value.
Shared code can have a known module without a unique type. Missing ownership
is not evidence that two functions belong together. Keep inferred signature
candidates separate from these declarations until independently verified.

### Object boundaries and close matches

Use radare2's optional `aaO` after function discovery to recover owners
from native symbols. Project files keep module and object names, including
bundle-local Metro IDs. Generated zignatures omit those IDs. For equal
similarity scores, `zb` and `zbr` prefer agreement on module, then an
object in the same scope, then origin. A close match remains a candidate.

ReceiverLayout joins class metadata with the calling convention before
expression mapping. Only a live receiver or a verified copy can name a
field. Conflicting declarations, ambiguous offsets and static members
leave memory accesses intact. An origin or a repeated offset on its own
cannot prove an instance relationship. Keep constructor and vtable
evidence scoped to the declaring type and subobject.
