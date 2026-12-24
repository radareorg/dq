# Optimization, analysis, and recovery passes

This document inventories the passes currently implemented in r2dq and compares
them with the optimizer in the sibling `../cfabric` checkout. The comparison is
an inspiration list, not a proposal to port CFabric wholesale: CFabric optimizes
native/netlist performance, whereas r2dq primarily optimizes **source recovery
and readability**.

Paths below are relative to the repository root unless stated otherwise.

## 1. r2dq pass model

There are three kinds of pass in `src/passes/`:

1. **Configurable IR passes** implement `OptimizationPass` and run in the order
   given by `pdqe.passes`.
2. **Analysis and control-flow recovery passes** compute facts or repair the CFG
   before/during structuring. They are not selected through `pdqe.passes`.
3. **AST cleanup and idiom-recovery passes** rewrite the high-level AST after
   structuring and, where needed, type propagation.

`src/passes/OptimizationPass.ts` defines the common IR interface:

```ts
interface OptimizationPass {
  readonly name: string;
  apply(fn: IRFunction): void;
}
```

Implementations mutate one `IRFunction` in place. `src/api/Script.ts` also
exposes `ConstPropPass`, `DeadCodeElimPass`, and `MemoryLiftingPass` to script
users as `passes.ConstPropPass`, `passes.DeadCodeElimPass`, and
`passes.MemoryLiftingPass`.

## 2. Configurable IR passes

| Configuration name | Implementation | Purpose and current limits |
| --- | --- | --- |
| `ConstProp` | `src/passes/ConstPropPass.ts` | **Constant propagation and folding.** Tracks known integer register constants independently in each basic block, substitutes matching-width values, and folds integer unary/binary expressions. It invalidates overlapping register aliases and respects calls, unlifted instructions, and state barriers. It also resolves conditional effects when their condition folds to a constant. It is not a whole-CFG constant-propagation analysis. |
| `MemLift` | `src/passes/MemoryLiftingPass.ts` | **Exact stack store-to-load forwarding.** Replaces a later integer register load with a previously stored constant or register value when base, offset, width, and type agree. It invalidates facts on aliases, register changes, calls, control flow, and uncertain effects. It works within one basic block. Scalar stack promotion runs separately after reaching definitions. |
| `DCE` | `src/passes/DeadCodeElimPass.ts` | **Conservative dead-instruction elimination.** Marks observable instructions and follows their register dependencies to a fixed point. Removes unused chains of pure assignments. It preserves control flow, calls, flags, memory operations, returns, unlifted instructions, and state barriers. Naked/interrupt functions and functions with observable registers are excluded. Calls, invalid instructions, unlifted operations, or opaque effects can make the pass abandon the function rather than risk removing hidden inputs. |

The default is:

```text
pdqe.passes=ConstProp
```

Enable all three, in order, with:

```text
pdqe.passes=ConstProp,MemLift,DCE
```

The names are case-insensitive when the engine looks them up. Unknown names are
reported and skipped. A pass exception is reported in the function diagnostics.

### `DCE` and `pdqe.deadcode` are different controls

Selecting `DCE` in `pdqe.passes` runs `DeadCodeElimPass` on the IR.
`pdqe.deadcode` separately controls direct branch cleanup before dataflow,
unused-pure-call removal and the restrictive scalar C cleanup. It
defaults to enabled and does **not** select the IR `DCE` pass.

Reaching-definitions and loop analyses have their own switches:

```text
pdqe.analysis.reachingdefs=true
pdqe.analysis.loops=true
```

Both default to enabled.

## 3. Analysis and control-flow recovery

| File | Purpose |
| --- | --- |
| [DirectBranchCleanup.ts](../src/passes/DirectBranchCleanup.ts) | **Redundant direct transfers.** With `pdqe.deadcode=true`, C and C++ recovery can merge private forward destinations and empty branch arms before dataflow. Forced gotos and IR rewriting hooks disable this step. |
| `src/passes/ReachingDefsPass.ts` | **Reaching-definitions/value data flow.** Iterates over the CFG to a fixed point and tracks general-purpose registers and simple stack-memory values. It models register aliases and widths, partial writes, merges, memory invalidation, and call clobbers. It produces per-instruction snapshots consumed by address, argument, return, Go, and other value recovery. Unknown states remain unknown rather than being guessed. |
| [ScalarSROA.ts](../src/passes/ScalarSROA.ts) | **Scalar stack promotion.** Identifies private, fixed-width stack slots before C structuring. The structurer binds inferred slots to typed locals. Reaching definitions identify copies eligible for removal after type propagation. |
| `src/passes/LoopRecoveryPass.ts` | **Natural-loop and iterator recovery.** Uses dominators to identify back edges, including rotated loops whose back edge points forward in address order. It collects loop members, entry/exit conditions, initializers, induction updates, pre-/post-test information, confidence, and missing facts for the structurer. It does not itself perform LICM or unrolling. |
| `src/passes/SwitchRecoveryPass.ts` | **Switch/CFG recovery.** Validates radare2 switch information, reconstructs case targets and successors, and supplements incomplete dispatch information. `IRBuilder` invokes it while constructing the analysis CFG, before the configurable IR-pass pipeline. |
| `src/passes/Arm64JumpTable.ts` | **ARM64 jump-table helper.** Recognizes ARM64 table-load/address patterns and decodes table entries for `SwitchRecoveryPass`. It is a helper, not an independently registered optimization pass. |

## 4. Automatic AST cleanup and recovery

These passes are called by `src/engine/Decompiler.ts`; they are not entries in
`pdqe.passes`.

| File | Purpose and activation |
| --- | --- |
| `src/passes/IntegerCleanup.ts` | **Restrictive scalar-C simplification.** After type propagation, propagates eligible local values, folds constants and constant branches, removes redundant casts/masks and selected inverse/complementary bit operations, simplifies zero identities, and removes unused locals or redundant return assignments. It recognizes exact popcount loops, rotates and integer selections. Across calls it only removes proven immutable stack copies. It skips unsupported memory, floating point, unstructured entries, custom frames, and non-scalar values. |
| [ReverseStrengthReduction.ts](../src/passes/ReverseStrengthReduction.ts) | **Constant division and remainder recovery.** Follows typed local definitions in small integer functions and matches expression trees after propagation. It uses [Reciprocal.ts](../src/ir/Reciprocal.ts) to prove the divisor. See the [worked example](#recovering-division-and-remainder). |
| [ExpressionDeduplication.ts](../src/passes/ExpressionDeduplication.ts) | **Local common subexpression elimination.** At the end of scalar C cleanup, shares repeated integer arithmetic through an existing local or a fresh fixed-width temporary. |
| `src/passes/ByteSwapLoop.ts` | **Exact adjacent-byte swap-loop recovery.** Recognizes a specific post-test loop containing two adjacent byte loads, crossed stores, pointer advancement, and counter decrement. It checks register roles and that scratch values are dead on exit, then rewrites the loop with clearer byte-pointer/counter locals. It is not a general `bswap` recognizer. For C it runs only when `deadcode` is enabled and there are no unlifted instructions. |
| [ByteAssembly.ts](../src/passes/ByteAssembly.ts) | **Unaligned byte loads.** Checks that each output byte comes from the correct address in one buffer. C and C++ emit byte-wise helpers for 16-, 32- and 64-bit loads. BPF Rust uses an unaligned read and an explicit byte order at offset zero. |
| [WrapperTail.ts](../src/passes/WrapperTail.ts) | **Direct tail calls.** Checks single-block wrappers for balanced stack adjustments, full-width saved registers and an identified external callee. |
| [Scratch.ts](../src/ir/Scratch.ts) | **Scratch-register liveness.** Remainder, bit-scan and byte-swap recovery check for overlapping reads and require a full overwrite on every path. |
| `src/passes/MemoryInitializationPass.ts` | **Copies and fills.** Combines consecutive loads and stores into `memcpy` when their byte ranges share a base and cannot overlap. For C/C++, collects compatible constant stores and constant `memset` calls through non-volatile pointer parameters. Where doing so reduces statement count, it rewrites contiguous regions as a `memset` plus exceptional stores. It respects byte order, overwrites, aliases, and barriers and does not fill unwritten gaps. |
| `src/passes/StridedMemoryLoopPass.ts` | **Repeated strided-statement folding.** For C/C++, fingerprints repeated statement groups whose memory addresses differ by a fixed byte stride and folds exact matches into an indexed `for` loop. It rejects volatile/hardware accesses and unsupported or varying operations. |
| `src/passes/ReadOnlyTablePass.ts` | **Read-only lookup-table to switch recovery.** Recognizes a bounded, guarded immutable table lookup that returns constants. After validating index signedness/width, base, stride, and result width, it reads the read-only bytes using target byte order and reconstructs a `switch` with a default path. |

### Related cleanup outside `src/passes/`

`src/analysis/CallEffects.ts` provides `eliminateUnusedPureCalls()`. When
`pdqe.deadcode` is enabled, the engine uses it after structuring to remove an
unused call only when call effects are proven pure. It preserves evaluation of
effectful arguments. This is AST call cleanup, not the configurable IR `DCE`
pass.

`src/analysis/CallInlining.ts` is also separate from `src/passes/`. Call
inlining is opt-in through `pdqe.inline=true` and radare2 function metadata; it
is not one of the three configurable IR passes.

## 5. Support infrastructure

| File | Role |
| --- | --- |
| `src/passes/OptimizationPass.ts` | Interface for configurable, in-place IR transformations. |
| `src/passes/DefinitionState.ts` | Shared reaching-definitions state: snapshots, register/memory maps, structural sharing, snapshot replay, and snapshot-value traversal. It is infrastructure, not a standalone pass. |

## 6. Where the passes run

The relevant order in `decompileFunction`/`transformFunction` is:

1. Build/normalize the CFG and lift instructions into `IRFunction`. Switch
   recovery happens during IR construction.
2. Invoke the optional `ir` script hook.
3. Run configured IR passes in `pdqe.passes` order.
4. Run language-specific value recovery and, when enabled, reaching-definitions
   analysis; recover address semantics from the resulting snapshots.
5. Perform applicable JVM/CIL stack recovery.
6. Run loop recovery when enabled.
7. Identify private C stack slots and structure the IR into a high-level
   `FunctionNode` AST.
8. Remove unused proven-pure calls when `deadcode` is enabled.
9. Invoke the optional `ast` hook and perform runtime/language recovery.
10. Propagate types.
11. Simplify proven stack copies in C. For eligible loop-free functions, run
    scalar propagation, reverse strength reduction and expression deduplication.
    Byte-swap recovery follows scalar cleanup.
12. For C/C++, run memory-initialization and strided-loop recovery, followed by
    typed memory-access rewriting.
13. Recover guarded read-only tables, prepare renderer-specific output, and
    invoke the `beforeRender` hook.

**Ordering rule:** all configured IR passes finish before reaching-definitions
and loop analysis. A future IR pass that changes values must invalidate or
update facts used by earlier passes. A future pass that changes CFG edges must
also update dominators, loop information, snapshots, and switch/case metadata,
or run early enough for those analyses to be recomputed afterward.

## 7. CFabric optimizer inventory

The inspected implementation is in the sibling checkout:

- `../cfabric/src/ir/opt.c`
- `../cfabric/src/ir/opt_sroa.inc`
- `../cfabric/src/ir/opt_ifconv.inc`
- `../cfabric/src/ir/opt_inline.inc`
- `../cfabric/src/ir/opt_licm.inc`
- `../cfabric/src/ir/opt_unroll.inc`

`cf_opt_netlist()` validates the IR, performs global-layout/address-taken
preparation, and runs multiple optimization rounds. It reuses cleanup after
transformations and reoptimizes callers after inlining. Later rounds handle
loop and layout optimizations. Setting `CF_NO_OPT` or the internal no-opt flag
skips optimization while retaining validation.

### Main value, memory, and dead-code passes

| CFabric pass | Purpose |
| --- | --- |
| `pass_const_and_sr` (`opt.c`) | Combines copy bypass, integer and floating-point constant folding, algebraic identities, strength reduction, immediate-ALU forms, fused compare/branch and compare/MUX forms, and base+offset memory folding. It folds constant branches, performs same-block redundant-load elimination and store-to-load forwarding, and uses local value numbering for pure-expression CSE. Limited single-predecessor/dominated-fallthrough snapshots extend load CSE across blocks. |
| `pass_dce` (`opt.c`) | Removes overwritten local flip-flop stores and performs backward worklist liveness from side-effect roots. Marking a node live marks its inputs live, so entire dead dependency chains disappear without repeatedly rescanning the whole core. Volatile operations and side-effecting roots remain live. |
| `pass_sroa` (`opt_sroa.inc`) | **Scalar replacement of aggregates.** Promotes non-escaping, type-consistent, fixed-offset stack slots/fields into flip-flop registers, eliminating stack traffic and enabling further inlining/return optimization. It looks through stack-address copies, rejects escaping or unsupported bases, handles slices, and applies register-pressure budgets. |
| `pass_dsp_fusion` (`opt.c`) | Fuses suitable integer/floating-point operations into DSP-style MADD, MSUB, ADD_SHL, FMADD, and FMSUB operations. This is backend-performance work, not source simplification. |

### CFG, branch, and idiom passes

| CFabric pass | Purpose |
| --- | --- |
| `pass_cfg_peephole` (`opt_sroa.inc`) | Threads jump-to-jump trampolines with bounded cycle protection, drops unreferenced labels when indirect branching permits, prunes instructions after unconditional terminators, removes fallthrough jumps, and simplifies branch-over-jump patterns. It excludes label-address cases and preserves floating-point compare/NaN behavior. |
| `pass_if_convert` (`opt_ifconv.inc`) | Converts suitable short if/else diamonds into branchless MUX/conditional operations, including some symmetric conditional stores. Target and safety checks avoid profitable-looking but incorrect transformations on targets without suitable selects. |
| `pass_branch_sink` (`opt_ifconv.inc`) | Sinks branches through Boolean MUX trees when one arm determines the result, then fuses leaf tests into compare-and-branch operations. Depth and node limits bound growth. |
| `pass_recognize_bit_idioms` (`opt_ifconv.inc`) | Recognizes exact bit-manipulation loops. The documented example is Kernighan popcount, `while (m != 0) { m &= m - 1; c++; }`, lowered to a direct population-count operation. |
| `pass_expand_const_div` (`opt_ifconv.inc`) | Lowers constant division/remainder using shifts/masks for suitable powers of two and Granlund–Montgomery magic multiplication for signed non-power-of-two divisors. It can reuse a quotient wire for quotient and remainder in the same block. |
| `pass_switch_tail_dup` (`opt_sroa.inc`) | Duplicates a short switch-dispatch header to the end of case arms in interpreter/state-machine loops, giving indirect branches separate predictor identities. This increases code size for native performance. |

### Function, loop, contract, and layout passes

| CFabric pass | Purpose |
| --- | --- |
| `inline_into_core` (`opt_inline.inc`) | Inlines small leaf/suitable functions into callers. Size, recursion, call-site, address-taken, register-pressure, and heat guards limit growth. It caches call-site counts and invalidates them when inlining changes the netlist. |
| `pass_licm` (`opt_licm.inc`) | Performs loop-invariant code motion for pure calculations and safe read-only loads, plus base+invariant address strength reduction and induction-variable strength reduction. It requires suitable natural loops/preheaders and is register-pressure aware. |
| `pass_loop_store_forward` (`opt_licm.inc`) | Performs loop-carried store-to-load scalar replacement when a stored value can safely supply a later load across iterations. |
| `pass_loop_unroll` (`opt_unroll.inc`) | Implements general runtime inner-loop unrolling, described by the implementation as 4x unrolling, with legality and resource checks. |
| `pass_loop_entry_peel` (`opt_unroll.inc`) | Peels suitable hot-loop entry iterations and adjusts latch fallthrough to improve the generated loop layout. |
| `pass_hoist_global_addrs` (`opt_unroll.inc`) | Hoists global-data-arena addresses and loop-invariant global-address calculations out of loops. |
| `pass_tail_accum_loop` (`opt_sroa.inc`) | Converts suitable associative self-recursion with an accumulator into a loop (tail-recursion-style loopification). |
| `pass_sibling_tail_calls` (`opt.c`) | Converts eligible call-plus-return sequences into sibling/tail calls. |
| `pass_null_checks` (`opt_inline.inc`) | Propagates limited nullability facts along fallthrough and single-predecessor forward edges to remove provably redundant null checks. Mutable/address-taken values and unsupported control flow invalidate facts. |
| `pass_contract_ranges` (`opt_inline.inc`) | Tracks integer ranges along suitable paths and removes contract checks proven unnecessary. Joins, loop headers, writes, and unsupported branches conservatively limit the facts. |
| `pass_outline_cold_exits` (`opt_sroa.inc`) | Outlines short cold loop exits so the hot loop body becomes straight-line fallthrough. |
| `pass_pair_const_stores` (`opt.c`) | Pairs compatible constant stores for backend efficiency. |

CFabric also has pre-optimization validators for outlined parallel regions and
spatially unrolled loops. These prove independence and absence of unsafe memory,
call, MMIO, and port-I/O effects; they are safety checks rather than optimization
passes. The pipeline registers a `callsite_scan` timing name, but the inspected
`cf_opt_netlist()` has no corresponding `OPT_PASS` invocation; call-site counting
is implemented inside the inlining support instead.

### CFabric diagnostics worth borrowing

- `CF_SKIP_PASS=name[,name]` disables named passes so a miscompilation can be
  bisected to one transformation.
- `CF_OPT_TRACE` reports per-pass timings.
- `CF_SROA_DEBUG` enables focused SROA decisions and rejection reasons.
- Rewrite helpers preserve source locations for newly emitted nodes.
- IR validation runs before and after optimization, and counters record constant
  folds, DSP fusions, dead pruning, and live-node counts.

## 8. What changed on the differential corpus

At `dd2f9099`, before reverse strength reduction, we compared the C output for
all 40 functions in [differential.c](../test/bin/differential/differential.c)
across the six checked-in binaries. Each cell counts function bodies or
signatures that differed from the default `ConstProp` output. Each row covers
40 functions. The last column counts functions with at least one explicit
`goto` in the default output.

| Target | Add MemLift | Add DCE | Add MemLift, DCE | With goto |
| --- | ---: | ---: | ---: | ---: |
| x86-64 -O0 | 1 | 0 | 1 | 1 |
| x86-64 -O2 | 0 | 0 | 0 | 2 |
| x86-64 -Os | 0 | 0 | 0 | 1 |
| AArch64 -O0 | 16 | 0 | 16 | 2 |
| AArch64 -O2 | 0 | 0 | 0 | 1 |
| AArch64 -Os | 0 | 0 | 0 | 0 |
| **Total out of 240** | **17** | **0** | **17** | **7** |

All 17 changes came from `MemLift` at `-O0`. For example, AArch64 `f_popcnt`
initialized its working variable directly from `arg1 ^ arg2`, saving two
argument copies. Adding `DCE` produced exactly the same text as `MemLift`
alone. This comparison cannot tell whether an IR pass changed instructions
that later cleanup already hides, or whether the output computes the right
answer. These small integer functions also say little about goto frequency in
larger programs.

To repeat the comparison, build the plugin and open each
`test/bin/differential/*.so` with `r2 -NN -e scr.color=0 -i ./r2dq.r2.js`.
Run `aa`, set `pdqe.lang=c`, leave recompilation off and compare the trimmed
output of `pdq @ sym.<name>` for each `f_*` symbol. Set `pdqe.passes` to
`ConstProp`, `ConstProp,MemLift`, `ConstProp,DCE` and
`ConstProp,MemLift,DCE` in turn. The original run used radare2 6.2.7 +41289.

### Recovering division and remainder

The source of `f_udiv10` is `return a / 10 + b % 10;` for two unsigned
32-bit inputs. In the x86-64 `-O2` binary, the compiler computes the quotient
of `b` once. The old output repeated `(arg2 * 3435973837) >> 35` four times
while expanding additions and a scaled address. IR common subexpression
elimination alone would miss this duplication.

Try the same function with and without scalar cleanup.

```sh
r2 -NN -e scr.color=0 -i ./r2dq.r2.js \
  -qc 'aa;pdq @ sym.f_udiv10;pdqe.deadcode=false;pdq @ sym.f_udiv10' \
  test/bin/differential/x86_64-O2.so
```

With cleanup enabled, the recovered expression preserves the input widths
even when the inferred parameters are wider.

```c
return (((uint32_t)arg1 / 10) + ((uint32_t)arg2 % 10));
```

The shared matcher runs after scalar propagation, when register names and
instruction selection no longer determine the shape of the match. For an
unsigned `n`-bit input it requires a wide product and a logical shift.
It derives a candidate divisor `d` from the multiplier `m` and shift `s`,
then checks `0 <= m*d - 2^s <= 2^(s-n)` using exact integers. For example,
`3435973837 * 10 - 2^35 = 2`, within the bound of 8. Signed recovery also
requires the sign extension, high-half adjustment when needed and correction
towards zero. A remainder requires the same dividend and a quotient scaled
by the proven divisor. A similar multiplier by itself is insufficient.

The matcher accepts 8-, 16-, 32- and 64-bit inputs. It also recognizes a
multiply-high followed by a separate logical shift when the intermediate
write preserves every bit of the high half. This recovered `/ 10` in a
MIPS32 test. The pass needs the full expression and reliable width evidence.
In separate RISC-V and PowerPC trials, consecutive register assignments
and an incorrectly lifted constant respectively prevented a match.

The earlier [ARM64](../src/semantics/Arm64Remainder.ts) and
[x86](../src/semantics/X86Remainder.ts) recognizers share the divisor proof.
They still check instruction-specific scratch registers and flags before
discarding instructions. The shared AST rewrite leaves those effects alone.

## 9. Priorities after the comparison

### 1. Pass diagnostics and bisection — easy, high-value infrastructure

Add an r2dq equivalent of `CF_SKIP_PASS`, per-pass timing/change counters, and
focused rejection logging. Preserve instruction/source locations when cloning
or replacing IR/AST nodes. This improves debugging even before adding new
optimizations and complements `REFLOW_DEBUG`.

### 2. Expression deduplication

The structurer limits duplication during register substitution. For large
integer expressions, `AstFixup` counts reads of the particular definition,
including overlapping register views. It keeps a producer with more than 64
AST nodes when multiple consumers would expand it. In-place return updates
also limit the number of nodes copied into repeated reads.

After division recovery, local value numbering compares typed scalar
expressions independently of their instruction addresses. It counts uses
from the outside in, so sharing a large expression also removes duplicate
uses of its children. A multiplication costs two units and other arithmetic
costs one. Saving at least three units justifies a local.

For example, the x86-64 `-O2` version of `f_mix64` previously printed the
entire initializer twice. It now computes it once.

```c
uint64_t tmp0 = ((18397679294719823053 * ((arg1 >> 33) ^ arg1)) ^ arg2);
return ((tmp0 >> 29) ^ tmp0);
```

Each write gives its destination a new value number, leaving expressions
over unchanged inputs available. Each branch has its own temporaries.
The pass skips conditional and short-circuit expressions and
inherits scalar cleanup's exclusions for calls, memory, floating point and
unstructured control flow. It preserves operand order, widths and signedness.

### 3. Scalar SROA

With `pdqe.deadcode=true`, C recovery now promotes private integer stack
slots to typed locals. The analysis uses the architecture's stack and frame
register roles. It compares byte ranges relative to the incoming stack
pointer, including saved registers. A candidate needs a complete entry-block
store and a later read, with a consistent width of 8, 16, 32 or 64 bits.
Existing local names take precedence. The structurer assigns unnamed slots
a collision-free name such as `var_sp_ch`.

This runs after reaching definitions, independently of the optional
`MemLift` pass. Keeping the original memory operations lets loop and ABI
recovery inspect them. After type propagation, an auto-named copy of a
constant or unchanged parameter can disappear when its definition reaches
every read. A mutable local can absorb its first straight-line update at
the update's original location. Later writes, branch joins and loop-carried
values stay explicit. The replacement preserves the storage conversion.

For example, AArch64 `-O0` [f_popcnt](../test/bin/differential/differential.c)
used to spill both inputs and then assign `var_ch = (var_ch ^ var_8h)`.
The default C output now starts the loop with

```c
int32_t var_4h = 0;
int32_t var_ch = (arg1 ^ arg2);
while ((var_ch != 0)) {
    var_ch = (var_ch & (var_ch - 1));
    var_4h = (var_4h + 1);
}
```

Compared with `0930cd0c`, 13 of the 240 differential outputs changed, saving
24 lines. All were `-O0` builds, six on x86-64 and seven on AArch64. All 13
passed the differential check. At this stage 187 builds matched the reference.
The [subsequent work](../PASSPLAN.md#p3--closing-the-audit) fixed the other
53 cases across P0 through P3.

[PrivateFrame](../src/passes/PrivateFrame.ts) tracks SP and FP relative to
the incoming stack pointer. A slot can survive a direct call in the entry
block when the callee has an exact register-only signature, the ABI preserves
the bases and the entire slot lies above the outgoing argument area within
the allocation. Reaching definitions can keep a constant or an entry value
saved before the call. Forwarding a live register also requires the callee
to preserve that register. Scalar cleanup only removes immutable copies
across calls and keeps the call itself.

The analysis skips escaping addresses, unknown aliases, dynamic or custom
frames, variadic functions, VM slots and incomplete lifts. Partial or
overlapping accesses disqualify the affected slots. Splitting aggregates
into fields remains future work.

### 4. Exact idiom recognizers — implemented for selected integer patterns

[BitPermutation](../src/passes/BitPermutation.ts) proves complete byte
swaps and bit reversals. [BitCount](../src/passes/BitCount.ts) recognizes
trailing zero counts from reversed inputs or a population count. The
[scan lifter](../src/semantics/BitScans.ts) checks zero behavior and flag
uses before replacing instruction-specific ESIL.

[IntegerPredicates](../src/semantics/IntegerPredicates.ts) saves overflow,
carry and borrow before destructive writes. A signed saturating return
can become `reflow_sat_add32(a, b)` when the test, wrapped sum and sign
mask agree. See the [P0 results](../PASSPLAN.md#p0--correctness) for the
cross-architecture tests and relative jump-table recovery.

CFabric's popcount recognizer resembles r2dq's byte-swap, memory-initialization,
strided-loop, and read-only-table recoveries. Additional recognizers should match
complete patterns, prove counter/scratch lifetimes and exit behavior, and preserve
edge cases such as odd byte counts. A recognized operation still needs valid
source-level semantics and typing. Do not invent an unavailable helper call just
because CFabric has a hardware opcode for it.

[PopcountLoop](../src/passes/PopcountLoop.ts) recognizes the bit-clearing
loop above after scalar promotion. It checks the initial count, pre-test or
zero guard, updates and return. [Rotate](../src/passes/Rotate.ts) recognizes
32-bit and 64-bit rotates with constant or variable counts. The C helpers
reduce both counts modulo the width so zero never shifts by the full width.

[IntegerSelection](../src/passes/IntegerSelection.ts) recovers min, max,
clamp, absolute value and absolute difference from typed selections and
selected arithmetic masks. Unsigned arithmetic preserves the magnitude
of the most negative integer. Clamp tests the lower bound first, which
matters when the upper bound can be smaller. See the [P1 results](../PASSPLAN.md#p1--readability-and-coverage)
for the differential and frame tests.

The [P2 results](../PASSPLAN.md#p2--structural-work) cover stack counters,
loop exits, multi-instruction reciprocal division and wrapper tail calls.
The [follow-up audit](../PASSPLAN.md#p3--closing-the-audit) brought the
corpus from 209 to 240 equivalent builds. Two lessons matter for future
passes.

* Signature and control-flow recovery must agree. On x86-64 `-O2` `f_break`,
  removing a spurious parameter exposed an uninitialized loop input. The
  remaining fix preserved the first iteration and the edge that skips the
  addition. The differential driver now promotes uninitialized reads to
  compiler errors.
* For C recompilation, [PackedWords](../src/passes/PackedWords.ts) models
  supported integer operations as 32-bit lanes. It checks which values are
  needed on entry, reads constant vectors from immutable storage and saves
  source lanes before an overlapping shuffle. In `f_crc`, shifting a
  zero-extended word as a 64-bit signed value produced a wrong mask on
  input `(1, 0)`. The shift needs the original 32-bit operand width.
  [PackedFrame](../src/passes/PackedFrame.ts) and
  [IndexedStackArray](../src/structurer/IndexedStackArray.ts) check frame
  bounds and index scales before merging fixed and indexed accesses.
  These recoveries are automatic in C recompilation mode.

The [packed IR](../src/ir/Packed.ts) now records all sources explicitly.
This matters even for a two-input operation. SSE `pandn` computes
`~old_dst & src`, while NEON `bic` and AltiVec `vandc` compute `a & ~b`.
The decoders put the complemented operand on the right, so
[PackedLanes](../src/passes/PackedLanes.ts) can use the same expression for
all three. A decoder must account for additional writes before using this
representation. AltiVec record forms update CR6 and remain excluded.

The [32-bit word suite](../test/bin/differential/word/word.c) also exposed
failures before optimization. Missing source registers made live arguments
disappear on MIPS and RISC-V. On PowerPC a conditional return needed the
value before the fallthrough assignment. Check radare2's input registers,
ESIL and branch type against the instructions before adding a rewrite.

The [integer runtime tests](../test/scripts/check-integer-semantics.ts)
exercise carry and borrow across basic blocks on x86-64 and AArch64.
At a join, every incoming path must still carry the same flag definition.
The `branch_array` example needs a different check. The two arms write
different values, but every continuing path initializes each cell that
the masked index can select. Recovering that array before dead-store
cleanup keeps the writes visible to the indexed read.

### 5. Worklist DCE

The optional [DCE pass](../src/passes/DeadCodeElimPass.ts) starts with
observable instructions and implicit ABI reads. Each newly live register
keeps all definitions of overlapping views, including alternatives at joins.
Marking a definition adds its inputs to the worklist. Dead chains and cycles
therefore disappear in one sweep. This analysis preserves memory accesses,
possible arithmetic traps, flag writes, stack state and control flow. It
does not distinguish overwritten definitions of the same live register.

Run `make -C test differential DIFFERENTIAL="--dce --audit"` to check
`ConstProp,DCE`. All 300 cases matched. With the local radare2 build,
93 were excluded by the function guards and 197 more had possible hidden
inputs. Neither the old nor the new pass removed instructions from the ten
remaining cases. The separate AArch64 `dead_copy_chain` fixture exercises
the difference. Both copies into W9 and W10 disappear and the original W1
still reaches the result. The pass remains opt-in.

### 6. CFG cleanup for demonstrated structuring problems

In the x86-64 `empty_diamond` example, both arms jump to the same addition.
The structurer used to emit the return three times. With dead-code cleanup
enabled, [DirectBranchCleanup](../src/passes/DirectBranchCleanup.ts) merges
the common destination before reaching definitions and loop discovery.
The runtime test checks for one return and verifies the sum under UBSan.

The early pass handles C and C++ functions with forward edges only. Each
removed transfer must write only the program counter, agree with the CFG
and have a side-effect-free condition. A destination with another entry
stays separate. Indirect jumps, switches, delay slots, back edges and
exception regions disable the pass. Surviving instructions keep their
addresses and the merged block records each bypassed jump.
[GotoLabeler](../src/structurer/GotoLabeler.ts) uses the same direct-target
check when redirecting unresolved gotos after structuring.

### 7. Later possibilities

- **LICM/loop-store forwarding:** reuse CFabric's invariance and safety ideas only
  when they improve recovered expressions. Native-code hoisting can increase live
  ranges and make decompiled loops less faithful.
- **Null/range propagation:** potentially useful for redundant-check removal, but
  it requires path-sensitive value facts beyond ordinary type propagation.
- **Inlining guards:** r2dq already has opt-in `CallInlining.ts`. Borrow
  CFabric's size/call-site/recursion guards rather than building another inliner.

## 10. Lower-priority CFabric transformations

Do not initially port DSP/FMA fusion, branchless if-conversion, constant-division
machine lowering, loop unrolling/peeling, global-address hoisting, cold-exit
outlining, switch-tail duplication, sibling-tail-call rewriting, or store
pairing. These optimize generated native/netlist code and can increase code size,
change control flow, or make decompiled source harder to read.

CFabric is most useful to r2dq as a source of **analysis techniques, conservative
validity checks, fixed-point/worklist implementations, and debugging
infrastructure**, not as a pass list to reproduce literally.

## 11. Evaluating a new pass

Compare the rendered output with the transformation enabled and disabled.
Count duplicated expressions, temporaries and gotos alongside output size.
Inspect the changed functions against their source. A shorter rendering can
still lose a cast, side effect or branch.

Keep positive and negative tests for widths, aliases, calls, unknown effects,
indirect control flow and loop back edges as applicable. Run
`make -C test differential` separately to compare recompiled C against the
source on 4,000 inputs per sample. Every build in both suites must compile
and match. The [test matrix](../test/README.md#differential-check) covers 300 cases on five
architectures. Use `DIFFERENTIAL=--audit` to group any failures by
compiler diagnostic and decompiler warning. A successful run covers the
sampled inputs and the checked-in objects. It cannot prove equivalence for
all inputs or compiler versions.
