# Cross-architecture recovery plan

**Status** The 13 original items, the follow-up audit and all six P4 items
are complete. All 300 differential cases match the reference
on 4,000 inputs each. See [P3](#p3--closing-the-audit) for the original
fixes. Counts in earlier sections describe the results at each milestone.

## Approach

Keep instruction decoding, delay slots, register windows, flag definitions and
calling conventions in their target adapters. Express their results in typed
IR. Share the proofs about widths, aliases, reaching definitions, liveness and
frame bounds. Recover exact operations in the IR or typed AST and let each
renderer choose a valid spelling.

```text
instruction lifting -> typed IR -> shared facts -> exact idioms
                   -> AST cleanup -> language-specific output
```

At `a2d8b91f` the [differential corpus](test/bin/differential/differential.c)
had 187 equivalent results and 53 failures
across 40 functions, two architectures and three optimization levels. The
following counts identify targets for investigation. Several failures can have
more than one cause.

| Function | Failures out of six | Observation |
| --- | ---: | --- |
| f_clz | 6 | Unsupported bit scans or bit reversal |
| f_collatz | 4 | Loop structure and conditions |
| f_sat | 4 | Lost overflow predicates |
| f_bswap | 3 | Invalid assignments to computed expressions |
| f_switch | 3 | Incorrect or uncompilable dispatch |
| f_popcnt | 0 | Verbose bit-clearing loops |
| f_rot | 0 | Shifts and guard expressions |
| f_minmax | 0 | Repeated tests and temporaries |

## P0 — Correctness

All four items are implemented. The P0 differential run matched 203 of
240 cases, up from 187. Each of the four targeted functions passes all
six builds on x86-64 and AArch64. The 37 failures at that point included 13
cases where the generated output gave no warning.

| Item | Shared implementation | Cases fixed | Equivalent after change |
| --- | --- | ---: | ---: |
| 1 | [Bit permutations](src/passes/BitPermutation.ts) | 3 | 190 |
| 2 | [Bit counts](src/passes/BitCount.ts) | 6 | 196 |
| 3 | [Relative tables](src/passes/RelativeTable.ts) | 3 | 199 |
| 4 | [Integer predicates](src/semantics/IntegerPredicates.ts) and [saturating returns](src/passes/IntegerCleanup.ts) | 4 | 203 |

### 1. Byte permutations (very high benefit, medium difficulty)

Fix compound updates of ESIL temporaries in [esil.ts](src/r2/esil.ts).
Generalize the bit mapping in [Bpf.ts](src/semantics/Bpf.ts) to prove exact
16-, 32- and 64-bit byte swaps and bit reversal. Keep memory ordering separate
from register permutations. Verify both byte orders. A complete map of
`x`'s bytes in reverse order should render as `__builtin_bswap32(x)` for a
32-bit value. Reject missing or mixed bits, volatile reads and extra effects.
Check all six `f_bswap` builds and the BPF unaligned-load tests.

### 2. Bit counting (very high benefit, medium difficulty)

Reuse CLZ and popcount. Recognize trailing zero counts, including CLZ after
bit reversal, leading zero counts from bit scans and exact software sequences.
Preserve input width, flags and behavior at zero. Require a proven nonzero
operand where a scan leaves the destination undefined. Test all six `f_clz`
builds. Keep instruction-specific decoding small and independently testable.

### 3. Jump tables (very high benefit, high difficulty)

Share the dispatch evidence used by [Arm64JumpTable](src/passes/Arm64JumpTable.ts),
[SwitchRecoveryPass](src/passes/SwitchRecoveryPass.ts) and
[FunctionFacts](src/analysis/FunctionFacts.ts). Track the checked selector,
bounds, table address, entry width, signedness, scale, target base and default.
Validate bytes and CFG targets before consuming setup instructions. Retain
unrelated definitions, aliased cases and the out-of-range path. In x86-64
`-Os` `f_switch`, recover `switch (a & 7)` instead of indexing the table again.

### 4. Overflow and carry (very high benefit, high difficulty)

Extract shared integer predicates from [ArmPredicates](src/semantics/ArmPredicates.ts)
and [ConditionRecovery](src/analysis/ConditionRecovery.ts). Recover signed
overflow, unsigned carry and borrow, chained additions and subtractions, and
saturating arithmetic. Capture inputs before destructive writes. Verify flag
polarity, width, intervening clobbers and wrapping arithmetic. Exercise
`f_sat`, checked arithmetic, branches and conditional moves.

The shared capture handles adjacent producers and consumers within one
block. Target adapters still determine which flags an instruction sets
and whether subtraction sets carry on borrow or no borrow. The C shortcut
for signed saturation requires a matching overflow test, wrapped result
and sign mask. Other forms keep their individual arithmetic and tests.
The [integer runtime suite](test/scripts/check-integer-semantics.ts)
checks carry and borrow chains, partial register writes, and overflow
branches under UBSan at three optimization levels.

## P1 — Readability and coverage

All four items are implemented. The P1 differential run stayed at 203 of
240 equivalent cases. All six builds of each of `f_popcnt`, `f_rot`,
`f_minmax`, `f_clamp` and `f_absdiff` pass. These functions already passed
before P1, so the output tests also check for the recovered operations.

| Item | Implementation | What the pass verifies |
| --- | --- | --- |
| 5 | [PopcountLoop](src/passes/PopcountLoop.ts) | The loop clears exactly one set bit per iteration and returns the count, including zero on empty input. |
| 6 | [Rotate](src/passes/Rotate.ts) | Both shifts use the same value and complementary counts at the same width. |
| 7 | [IntegerSelection](src/passes/IntegerSelection.ts) | Typed comparisons agree with the selected values. Clamp keeps the original test order even when the bounds cross. |
| 8 | [PrivateFrame](src/passes/PrivateFrame.ts) | A fixed allocation survives a direct call with known register arguments and reserved stack space. |

The [frame tests](test/private-frame-test.ts) use synthetic 32-bit and 64-bit
register profiles. The proof covers straight-line calls in the entry block.
It requires an exact callee signature and known ABI layout. A missing layout,
address escape or clobbered base stops the proof. Other blocks can still read
the proven slots. Target-specific frame restoration remains in the adapters.

5. **Popcount loops** (high benefit, low to medium difficulty). After scalar
   promotion recognize `c = 0` followed by `while (x) { x &= x - 1; c++; }`.
   Check pre-tests, guarded post-tests, zero entry, scratch values and exit
   liveness. Aim for `__builtin_popcount((uint32_t)(arg1 ^ arg2))` in `f_popcnt`.
6. **Rotates** (high benefit, low difficulty). Extend the
   [rotate example](examples/scripts/recover-rotate.ts) to variable counts.
   Lower complementary logical shifts of the same input to RotL or RotR.
   Preserve masked counts, width and the zero case in `f_rot`.
7. **Min, max, clamp and absolute value** (high benefit, medium difficulty).
   Share Xtensa, ARM predicate and ternary recovery through typed selections.
   Prove signedness, bounds, overflow behavior and single evaluation. Check
   `f_minmax`, `f_clamp`, conditional moves, branches and arithmetic masks.
8. **Private frame analysis** (high benefit, medium to high difficulty).
   Generalize [Arm64Frame](src/semantics/Arm64Frame.ts), the literal SP and
   64-bit checks in [Storage](src/ir/Storage.ts) and the SP preservation check
   in [ReachingDefsPass](src/passes/ReachingDefsPass.ts). Use ArchModel,
   allocation ranges, call conventions, outgoing arguments and escape analysis
   to extend [ScalarSROA](src/passes/ScalarSROA.ts) across proven safe calls.

## P2 — Structural work

All five items are implemented. The differential corpus improved from 203 to
209 equivalent builds. All six builds of `f_collatz` and all six builds of
`f_sdiv7` now match the source on 4,000 inputs each.

| Item | Implementation | Scope and evidence |
| --- | --- | --- |
| 9 | [Scratch](src/ir/Scratch.ts) | Check each incoming register independently on every successor path. Overlapping reads, partial writes, calls and cycles without a full overwrite keep the value live. |
| 11 | [LoopRecoveryPass](src/passes/LoopRecoveryPass.ts) and [InstructionMapper](src/structurer/InstructionMapper.ts) | A load, update and spill to the same slot in the latch keeps the scratch register out of the loop initializer. Structure the original CFG and capture a zero test before a spill or an overwrite. Fixed four builds. |
| 13 | [ReverseStrengthReduction](src/passes/ReverseStrengthReduction.ts) and [ProductScratch](src/passes/ProductScratch.ts) | Follow bounded local definitions and check signed high-half corrections. Two optimized x86-64 builds already had the right arithmetic but listed product registers as extra parameters. Removing those inferred parameters fixed both. |
| 10 | [ByteAssembly](src/passes/ByteAssembly.ts) and [MemoryInitializationPass](src/passes/MemoryInitializationPass.ts) | Prove complete 16-, 32- and 64-bit loads in either byte order. Combine adjacent copies only for disjoint ranges of one base. Keep volatile accesses and gaps. |
| 12 | [WrapperTail](src/passes/WrapperTail.ts) | Require a single block, a direct jump to a known function entry, balanced stack adjustments and exact register restores. Synthetic x86-64 and AArch64 argument shuffles both produced `return sink(b)`. |

### Original scope

9. Share scratch-register liveness checks across remainder, byte-swap and
   idiom recovery. Include overlapping registers and all successor paths.
10. Extend BPF byte assembly and memory initialization to endian-aware
    unaligned loads, copies and fills. Preserve volatile access and alias rules.
11. Recover induction variables and loop exits. Start with `f_collatz` and
    verify zero iterations, nested guards and back edges.
12. Generalize frame restoration and tail-call proofs for wrappers. Require
    identified callees and preserved ABI state.
13. Generalize remaining ARM64 and x86 reciprocal sequences across intermediate
    definitions, reusing the shared constant-division proof.

## P2.5 — Differential correctness audit

Run `make -C test differential DIFFERENTIAL=--audit` to group failures by
compiler diagnostic and decompiler warning. Add `--show` to inspect generated
C. Both modes apply the same checks.

Of the original 37 failures, P2 fixed six, including three without a warning.
At the end of P2, **31 cases** stopped at compilation on Apple Clang 21.
The first compiler error gives a starting point. Further errors or incorrect
results can remain behind it.

### Original ten cases without a decompiler warning

| Priority | Builds | First problem and next check |
| --- | --- | --- |
| 1 | `f_break` x86-64 O2 | The inferred third argument is unused. Supplying it exposes a read of uninitialized `rdx` before the loop increment. Check the first iteration and the edge that skips the addition. |
| 2 | `f_call` AArch64 and x86-64 O2 and Os | All four emit `f_clamp()` with no arguments. Trace the untouched first argument and masked second argument through the PLT call. Check the second call separately. |
| 3 | `f_adc` x86-64 O0 and `f_break` x86-64 Os | Both add an unused third parameter. Both bodies matched 4,000 inputs when the diagnostic driver supplied zero. Prove the extra register is scratch before removing the parameter. |
| 4 | `f_sumto` x86-64 O2 and Os | Both use an undeclared `xmm2_lane1` and infer a floating-point parameter. Check vector initialization and lane extraction together. |
| 5 | `f_stackarr` AArch64 O0 | The code indexes a scalar `var_18h`. Prove the eight-element array's range and index scale before changing its type. |

The audit used a temporary third argument to isolate signature problems.
The final runner always calls the generated function with the two original
arguments. It treats compiler diagnostics for uninitialized reads as errors.

### Original twenty-one cases with a decompiler warning

| First compiler error | Builds | Functions |
| --- | ---: | --- |
| Missing flag names | 5 | `f_andor` (2), `f_dowhile` (2), `f_fall` (1) |
| Missing integer type names | 4 | `f_sumto` (2), `f_dowhile` (1), `f_stackarr` (1) |
| Missing stack or frame register names | 3 | `f_stackarr` (3) |
| Missing scalar or vector register names | 4 | `f_adc` (2), `f_crc` (2) |
| Unknown effect | 3 | `f_adc`, `f_stackarr`, `f_crc` |
| Unresolved indirect jump | 2 | `f_fall` (2) |

## P3 — Closing the audit

All 31 cases above now compile and match the reference. These counts group
each build once, even when it needed more than one correction.

| Functions | Builds fixed | Evidence used for recovery |
| --- | ---: | --- |
| `f_call` | 4 | Resolve the local PLT destination and use its signature to forward untouched arguments and masked values. |
| `f_andor`, `f_dowhile` | 5 | Recover signed conditional comparisons and keep the loop condition across disjoint stack stores. |
| `f_break`, `f_adc`, `f_crc` | 6 | Check register reads over the full CFG before changing inferred arguments. Enter rotated loops at the correct header and keep skip and exit paths separate. |
| `f_fall` | 3 | Verify the relative jump table, preserve independent initial values and keep the shared suffix of falling-through cases. |
| `f_stackarr` | 3 | [IndexedStackArray](src/structurer/IndexedStackArray.ts) checks that the mask, element scale and loop bound or fixed stores agree. |
| `f_sumto` | 4 | [PackedWords](src/passes/PackedWords.ts) checks incoming lane definitions over the CFG. A scalar remainder may enter at either its test or its update. |
| `f_crc`, `f_adc` | 3 | Preserve signed shift widths, compare masks, high products and both halves of a spilled vector. |
| `f_stackarr` | 3 | [PackedFrame](src/passes/PackedFrame.ts) verifies the frame extent and indexed traversals before combining vector stores and scalar accesses. |

The packed lowering runs for C recompilation of supported little-endian
AArch64 and x86-64 integer leaves. It keeps the original body when an
instruction, incoming value, memory access or control-flow edge cannot be
accounted for. The output uses scalar lane operations. This corpus does
not establish support for arbitrary SIMD code.

All 249 integration checks passed, including paired variadic stores, string pointer
tables, LLVM counters, C++ virtual calls and Swift receiver recovery. Updated
syntax checks still verify the returned value or the local passed to the
call. The 63 roundtrip tests passed in 342 executions of rebuilt programs.
Runtime checks also exercise firmware vectors and thunk signatures.

## P4 — Extending coverage

### 1. Shared packed integer IR — complete

[Decoders](src/semantics/Packed.ts) turn structured SSE, NEON and AltiVec
operands into [packed operations](src/ir/Packed.ts). Each operation names
its inputs, destination and active lanes. [PackedLanes](src/passes/PackedLanes.ts)
implements arithmetic, masks, comparisons, shifts, shuffles and reductions.
An overlapping shuffle samples the source before writing its destination.
SSE `pandn` complements the old destination, while NEON `bic` and AltiVec
`vandc` complement the second input.

Whole-function SIMD recovery for C requires a supported little-endian x86-64
or AArch64 leaf with a scalar result. PowerPC supplies register-only word
operations to IR consumers. Dotted comparisons also update CR6 and stay
outside this representation. radare2 `1c44ba91f1` adds AltiVec word ESIL
and tests both 32-bit little-endian and 64-bit big-endian operation.

### 2–5. Cross-block recovery and cleanup

| Item | Implementation and limits |
| --- | --- |
| 2. Carry chains across blocks (complete) | [IntegerPredicates](src/semantics/IntegerPredicates.ts) saves carry or borrow across direct edges when every path agrees on the producer. Calls, competing definitions and unproved loop inputs block capture. |
| 3. Stack objects across branches (complete) | [IndexedStackArray](src/structurer/IndexedStackArray.ts) intersects initialized cells on continuing paths before cleanup, with checks for frame changes, widths, masks and escapes. |
| 4. Worklist dead-code elimination (complete) | [DCE](src/passes/DeadCodeElimPass.ts) follows register dependencies from observable effects, including overlapping views, control inputs and implicit ABI results. See the [measurements](doc/passes.md#5-worklist-dce). |
| 5. CFG cleanup (complete) | [DirectBranchCleanup](src/passes/DirectBranchCleanup.ts) merges private forward destinations and empty arms before dataflow. It retains instruction addresses and bypassed jumps and skips indirect transfers, delay slots, loops and exception regions. |

### 6. Differential coverage on three more targets — complete

The [word suite](test/bin/differential/word/word.c) adds ten two-input
operations built at O2 and Os for RV32, little-endian MIPS32 and big-endian
PowerPC32. These 60 cases exercise scalar arithmetic, carry, masks, shifts
and rotation. The original 40-function suite still runs at O0, O2 and Os
on x86-64 and AArch64. Only the original suite exercises SIMD recompilation.

The expansion initially passed 35 of 60 cases. A conditional return on
PowerPC needs the value at the taken edge, before the fallthrough overwrites
it. MIPS and RISC-V also needed corrections to the operand data and ESIL
provided by radare2. See the [fixture requirements](test/README.md#differential-check)
for the corresponding revisions.

## Delivery and validation

Run `make fmt`, `make` and `make test`. The [differential runner](test/scripts/check-differential.ts)
checks twelve committed objects against the two sources in **1,200,000 comparisons**.
Missing output, compilation errors, execution failures and mismatches fail
the run. There is no failure allowlist. Use
`make -C test differential DIFFERENTIAL="--show x86_64-O2:f_break"` to inspect
a single case. Keep the fixture binaries unchanged and cover near misses
with synthetic tests.
