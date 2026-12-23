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
| `MemLift` | `src/passes/MemoryLiftingPass.ts` | **Exact stack store-to-load forwarding.** Replaces a later integer register load with a previously stored constant or register value when base, offset, width, and type agree. It invalidates facts on aliases, register changes, calls, control flow, and uncertain effects. Despite its name, it does not yet perform general stack-variable reconstruction or SROA, and it works within one basic block. |
| `DCE` | `src/passes/DeadCodeElimPass.ts` | **Conservative dead-instruction elimination.** Collects register reads and removes instructions whose register writes are unused and whose effects are fully modeled. It preserves control flow, calls, flags, memory operations, returns, unlifted instructions, and state barriers. Naked/interrupt functions and functions with observable registers are excluded. Calls, invalid instructions, unlifted operations, or opaque effects can make the pass abandon the function rather than risk removing hidden inputs. |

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
`pdqe.deadcode` separately controls additional structurer and AST cleanup,
including unused-pure-call removal and the restrictive scalar C cleanup. It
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
| `src/passes/ReachingDefsPass.ts` | **Reaching-definitions/value data flow.** Iterates over the CFG to a fixed point and tracks general-purpose registers and simple stack-memory values. It models register aliases and widths, partial writes, merges, memory invalidation, and call clobbers. It produces per-instruction snapshots consumed by address, argument, return, Go, and other value recovery. Unknown states remain unknown rather than being guessed. |
| `src/passes/LoopRecoveryPass.ts` | **Natural-loop and iterator recovery.** Uses dominators to identify back edges, including rotated loops whose back edge points forward in address order. It collects loop members, entry/exit conditions, initializers, induction updates, pre-/post-test information, confidence, and missing facts for the structurer. It does not itself perform LICM or unrolling. |
| `src/passes/SwitchRecoveryPass.ts` | **Switch/CFG recovery.** Validates radare2 switch information, reconstructs case targets and successors, and supplements incomplete dispatch information. `IRBuilder` invokes it while constructing the analysis CFG, before the configurable IR-pass pipeline. |
| `src/passes/Arm64JumpTable.ts` | **ARM64 jump-table helper.** Recognizes ARM64 table-load/address patterns and decodes table entries for `SwitchRecoveryPass`. It is a helper, not an independently registered optimization pass. |

## 4. Automatic AST cleanup and recovery

These passes are called by `src/engine/Decompiler.ts`; they are not entries in
`pdqe.passes`.

| File | Purpose and activation |
| --- | --- |
| `src/passes/IntegerCleanup.ts` | **Restrictive scalar-C simplification.** After type propagation, propagates eligible local values, folds constants and constant branches, removes redundant casts/masks and selected inverse/complementary bit operations, simplifies zero identities, and removes unused locals or redundant return assignments. It deliberately bails out for unsupported memory, calls, floating point, loops, unstructured entries, custom frames, and non-scalar values. It already contains some algebraic cleanup, so it should be considered before adding a duplicate AST simplifier. |
| `src/passes/ByteSwapLoop.ts` | **Exact adjacent-byte swap-loop recovery.** Recognizes a specific post-test loop containing two adjacent byte loads, crossed stores, pointer advancement, and counter decrement. It checks register roles and that scratch values are dead on exit, then rewrites the loop with clearer byte-pointer/counter locals. It is not a general `bswap` recognizer. For C it runs only when `deadcode` is enabled and there are no unlifted instructions. |
| `src/passes/MemoryInitializationPass.ts` | **Constant-memory initialization combining.** For C/C++, collects compatible constant stores and constant `memset` calls through non-volatile pointer parameters. Where doing so reduces statement count, it rewrites contiguous regions as a `memset` plus exceptional stores. It respects byte order, overwrites, aliases, and barriers and does not fill unwritten gaps. |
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
7. Structure the IR into a high-level `FunctionNode` AST.
8. Remove unused proven-pure calls when `deadcode` is enabled.
9. Invoke the optional `ast` hook and perform runtime/language recovery.
10. Propagate types.
11. Run eligible C scalar cleanup and byte-swap recovery.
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

## 8. Best ideas to adopt in r2dq

### 1. Pass diagnostics and bisection — easy, high-value infrastructure

Add an r2dq equivalent of `CF_SKIP_PASS`, per-pass timing/change counters, and
focused rejection logging. Preserve instruction/source locations when cloning
or replacing IR/AST nodes. This improves debugging even before adding new
optimizations and complements `REFLOW_DEBUG`.

### 2. CFG peephole cleanup — high value, relatively contained

CFabric's jump threading, unreachable-code pruning, and fallthrough cleanup could
reduce residual gotos and simplify structuring. r2dq has AST/goto and unreachable
return cleanup, but no equivalent general IR CFG-peephole pass in
`src/passes/`.

A port must preserve indirect-branch targets, computed gotos, exception edges,
delay slots, and CFG provenance. Run it before reaching-definitions/loop recovery,
or explicitly rebuild all dependent facts.

### 3. Local pure CSE and broader algebraic cleanup — high value

CFabric's local value numbering is a useful model for eliminating repeated pure
expressions. r2dq has constant folding and exact stack-load forwarding, but no
general IR expression-CSE pass. `IntegerCleanup.ts` already performs selected
AST algebraic simplifications, so new work should target the actual IR gap rather
than duplicate that file.

Start within a basic block. Canonicalize commutative operands only when width,
signedness, and floating-point behavior permit. Invalidate entries at calls,
stores, flags, barriers, and uncertain effects. Cross-block CSE can come later
using dominators and reaching definitions. For decompilation, prefer removing
duplicate temporaries without duplicating large expressions into many use sites.

### 4. Worklist DCE — useful upgrade with strict safeguards

CFabric's side-effect-root/worklist approach naturally removes dead dependency
chains. r2dq's current DCE uses a fixed read set and conservatively abandons
functions with calls or unknown effects.

A richer liveness implementation could remove more dead chains, but it must keep
r2dq's protections for custom ABIs, hidden register inputs, observable registers,
naked/interrupt functions, flags, implicit returns, memory effects, unlifted
operations, and opaque state. Dead-store elimination additionally needs alias
and may-write analysis; register liveness alone is insufficient.

### 5. Scalar-first SROA — promising extension of MemLift

CFabric's SROA is the natural longer-term extension of `MemoryLiftingPass`:
turn proven non-escaping stack storage into source variables instead of only
forwarding individual loads in one block.

Start with scalar, fixed-offset, type-consistent slots. Require escape and access
proofs; reject address-taken or ambiguously aliased storage, dynamic frames,
varargs, custom frames, unsupported partial/overlapping accesses, and VM semantic
slots. Aggregate/field promotion and register-pressure heuristics can follow only
after scalar promotion is well tested. CFabric's flip-flop pressure budgets are
not directly applicable to readable decompiler output.

### 6. Exact idiom recognizers — consistent with the existing design

CFabric's popcount recognizer resembles r2dq's byte-swap, memory-initialization,
strided-loop, and read-only-table recoveries. Additional recognizers should match
complete patterns, prove counter/scratch lifetimes and exit behavior, and preserve
edge cases such as odd byte counts. A recognized operation still needs valid
source-level semantics and typing; do not invent an unavailable helper call just
because CFabric has a hardware opcode for it.

### 7. Later possibilities

- **LICM/loop-store forwarding:** reuse CFabric's invariance and safety ideas only
  when they improve recovered expressions. Native-code hoisting can increase live
  ranges and make decompiled loops less faithful.
- **Null/range propagation:** potentially useful for redundant-check removal, but
  it requires path-sensitive value facts beyond ordinary type propagation.
- **Inlining guards:** r2dq already has opt-in `CallInlining.ts`. Borrow
  CFabric's size/call-site/recursion guards rather than building another inliner.

## 9. Lower-priority CFabric transformations

Do not initially port DSP/FMA fusion, branchless if-conversion, constant-division
machine lowering, loop unrolling/peeling, global-address hoisting, cold-exit
outlining, switch-tail duplication, sibling-tail-call rewriting, or store
pairing. These optimize generated native/netlist code and can increase code size,
change control flow, or make decompiled source harder to read.

CFabric is most useful to r2dq as a source of **analysis techniques, conservative
validity checks, fixed-point/worklist implementations, and debugging
infrastructure**, not as a pass list to reproduce literally.

## 10. Suggested implementation order

1. Add pass skipping, timing/change statistics, and focused diagnostics.
2. Add conservative CFG peephole cleanup with analysis invalidation tests.
3. Add local pure-expression CSE and only the algebraic rules not already covered
   by `IntegerCleanup.ts`.
4. Extend DCE with worklist liveness while retaining unknown-effect safeguards.
5. Add scalar SROA/stack-variable promotion with escape and alias proofs.
6. Add exact, high-value idiom recognizers.
7. Consider loop, range, and null fact propagation only after the foundations
   above are reliable.

Every new transformation should have positive and negative tests, especially for
aliases, partial register writes, calls, unknown effects, indirect control flow,
and loop back edges. For readability passes, compare decompiled output with
optimization disabled as well as checking semantic preservation.
