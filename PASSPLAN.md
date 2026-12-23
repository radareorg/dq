# Cross-architecture recovery plan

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
has 187 equivalent results and 53 [known failures](test/bin/differential/known.json)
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

All four items are implemented. The differential run now matches 203 of
240 cases, up from 187. Each of the four targeted functions passes all
six builds on x86-64 and AArch64. The 37 remaining failures include 13
cases where the generated output gives no warning.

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

All four items are implemented. The differential corpus remains at 203 of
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
C. The audit never updates [known.json](test/bin/differential/known.json).

Of the original 37 failures, P2 fixed six, including three without a warning.
All **31 remaining failures** stopped at compilation on Apple Clang 21.
The first compiler error gives a starting point. Further errors or incorrect
results can remain behind it.

### Ten cases without a decompiler warning

| Priority | Builds | First problem and next check |
| --- | --- | --- |
| 1 | `f_break` x86-64 O2 | The inferred third argument is unused. Supplying it exposes a read of uninitialized `rdx` before the loop increment. Check the first iteration and the edge that skips the addition. |
| 2 | `f_call` AArch64 and x86-64 O2 and Os | All four emit `f_clamp()` with no arguments. Trace the untouched first argument and masked second argument through the PLT call. Check the second call separately. |
| 3 | `f_adc` x86-64 O0 and `f_break` x86-64 Os | Both add an unused third parameter. Both bodies matched 4,000 inputs when the diagnostic driver supplied zero. Prove the extra register is scratch before removing the parameter. |
| 4 | `f_sumto` x86-64 O2 and Os | Both use an undeclared `xmm2_lane1` and infer a floating-point parameter. Check vector initialization and lane extraction together. |
| 5 | `f_stackarr` AArch64 O0 | The code indexes a scalar `var_18h`. Prove the eight-element array's range and index scale before changing its type. |

The diagnostic driver supplies a third argument only when it appears once
in the generated C, in the parameter list. It treats uninitialized reads
as compiler errors. Results from that driver never count as passes.

### Twenty-one cases with a decompiler warning

| First compiler error | Builds | Functions |
| --- | ---: | --- |
| Missing flag names | 5 | `f_andor` (2), `f_dowhile` (2), `f_fall` (1) |
| Missing integer type names | 4 | `f_sumto` (2), `f_dowhile` (1), `f_stackarr` (1) |
| Missing stack or frame register names | 3 | `f_stackarr` (3) |
| Missing scalar or vector register names | 4 | `f_adc` (2), `f_crc` (2) |
| Unknown effect | 3 | `f_adc`, `f_stackarr`, `f_crc` |
| Unresolved indirect jump | 2 | `f_fall` (2) |

## Delivery and validation

The original suggested sequence was ESIL temporaries, byte permutations,
bit counting, popcount loops, rotates, jump tables, overflow and carry,
min/max/clamp, private frames, then loop recovery. The first five share
bit-operation tests and address nine existing failures. For this delivery,
finish P0 first, grouping the parser repair with byte permutations and
committing each P0 item independently.

For each item add positive and near-miss tests, including architecture-neutral
inputs. Compare generated code with the source, run focused fixtures and
`make -C test differential` (4,000 inputs per compilable case). Only remove
verified fixes from the known failures. Run `make fmt`, `make` and `make test`.
Keep the checked-in binaries unchanged. Extend coverage to other targets with
synthetic IR and available fixtures before broadening a match.
