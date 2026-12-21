# RFC: Choosing a value representation for r2dq

Draft for discussion · Revised 2026-12-21 · Lifting through structuring

## Summary

**Keep the ordered control-flow graph (CFG) and the current fixed-point
pass in production.**
Compare demand-driven queries over block summaries with pruned static
single assignment (SSA) for registers. Which pair of values reaches a call
when two branches prepare its arguments and a later loop updates them?

[FLOW-1](redesign.md#flow-1b--evaluate-memory-versions-on-a-diamond)
already found two failures that a new representation would inherit. A
guarded packet lost an unconditional write, and a saved load was confused
with permission to load again. Fixing transfer rules solved both examples.
Use them as controls. The case for a new representation needs a failure
that survives correct transfers.

The most promising separate experiment is to delay choosing a source
interpretation when the evidence is incomplete. A machine read can have
one precise definition and several plausible source types. SSA addresses
the first question. [Competing interpretations](#what-to-borrow-from-recent-work)
address the second. Test them independently.

Keep ESIL expression trees, the script API and the structured AST stable.
[The experiment plan](#migration) defines when to adopt a change, when
to keep the simpler option and which code a successful trial must retire.

### Roadmap

```text
Ordered instructions + CFG + scoped facts
                   |
         Value and effect queries
     A. current   B. demand   C. SSA     (compare offline, select one)
                   |
         Semantic recovery + evidence
                   |
        Optional source interpretations
                   |
        Equivalent expression selection
                   |
           Structured AST → renderers
```

1. FACTS-1 landed against today's IR. A fact names a program point and
   storage, so importing one never depends on a particular value numbering.
2. The [first offline trial](value-trial.md) found a lost constant pair
   in a compiled caller. The source still passed both arguments correctly.
3. Reusing the local scan, indexing writes and building demanded block
   arguments all answered the same 15 join-sensitive reads. Repeated distant
   reads favored indexing. Keep the existing pass until a real consumer
   meets the [adoption criteria](#adoption-and-stop-conditions).
4. Hold the selected analysis fixed while testing deferred interpretations.
5. Try bounded local equality saturation only where direct simplification
   rules still depend on their execution order. Count the rules it replaces.

These stages describe decisions. Each experiment can end with the existing
implementation still in place.

## Current state

- [IRInstruction and IRBasicBlock](../src/ir/IR.ts) keep ordered instructions,
  expression trees and sets of incoming and outgoing blocks. One instruction
  may produce several results and effects.
- [ReachingDefsPass](../src/passes/ReachingDefsPass.ts) solves block states
  and replays instructions to expose a snapshot before each address.
  [DefinitionState](../src/passes/DefinitionState.ts) shares unchanged maps
  during replay and builds the editable memory name map on demand. Count
  actual captures and exposed maps before estimating savings.
- `mergeMaps` retains values that agree under `sameIRValue`. Otherwise it
  records `null`. That answer loses both the contributing edges and the
  distinction between a merge and a clobber. A missing register can still
  be blocked by a call or opaque effect.
- [CallArgRecovery](../src/structurer/CallArgRecovery.ts) has a scan bounded
  at 500 instructions. [ConditionRecovery](../src/analysis/ConditionRecovery.ts)
  searches for flag producers. Keep their ABI and predicate checks when
  replacing the searches.
- [Decompiler](../src/engine/Decompiler.ts) requests ordinary snapshots.
  [GoRecovery](../src/semantics/GoRecovery.ts) analyzes twice across edits.
  [RegisterReturns](../src/analysis/RegisterReturns.ts) can request block
  exits with a different call policy. Four call sites do not imply four
  equivalent builds. Reuse requires the same IR revision and effect policy.

### Historical baseline

The original review measured `/bin/ls` `main` on macOS arm64 with radare2
6.2.7 in December 2026.

| Metric |                           Value |
| --- | --- |
| Lines of output |                             774 |
| `goto` statements |                              64 |
| Lines naming raw registers (`x0`, `x8`, `w10`, `sp`) |                             409 |
| `pdq` time for `main` | about 3.0 s (`aaa` takes 0.5 s) |

The original output included these patterns.

```c
sp = (sp - 96);              // frame code leaks into output
int64_t var_20h_2 = x24;
x8 = 1;
x9 = &global_DATA0;          // dead store
*((uint32_t *)(global_0x10000c02c)) = x8;
x16 = (x0 - 37);
switch (x16) {               // selector bias not folded
```

These are historical observations from one binary. A raw register can
also indicate missing ABI evidence. A dead store requires an effect proof,
and a goto is a structuring decision. Track those separately from lost joins.

## Alternatives considered

### The deciding example

Suppose two paths prepare the arguments to a call. Both paths are feasible.

```text
left:   x0 = a; x1 = 1; goto join
right:  x0 = b; x1 = 2; goto join
join:   consume(x0, x1)
```

| Representation | Answer at the call | Cost or limitation |
| --- | --- | --- |
| Present snapshots | Both registers disagree | Cannot recover either argument from this query alone |
| Sets of reaching definitions | `{a, b}` and `{1, 2}` | Independent sets also admit the impossible pairs `(a, 2)` and `(b, 1)` |
| Edge-indexed reaching definitions | `left → (a, 1)`, `right → (b, 2)` | Sufficient for this join. A later use needs a way to refer back to the join |
| Block-argument SSA | `left → join(a, 1)`, `right → join(b, 2)`, `join(p, n) → consume(p, n)` | Gives each merged value a reusable identity. Exiting SSA must preserve simultaneous assignment |

Both of the last two preserve the correlation **if consumers retain the
edge**. Even SSA loses it if a solver computes independent sets for `p` and
`n`. The advantage appears when `p` is used again after another join or fed
around a loop. A use names one definition, and walking that definition
reveals the alternatives. With chains, each client must follow several
definitions or share a query that gives the merge an identity.

Use [non-SSA use-def chains](https://cpp.docs.hex-rays.com/classmbl__graph__t.html)
as the comparison. They support copy propagation and sparse queries too.
Both designs must invalidate stale links after rewrites. Keep the existing
query if the only benefit is a faster local scan.
For a single local read, [RegisterInputs](../src/analysis/RegisterInputs.ts)
already handles that job.

### Which choices actually compete?

| Choice | What we gain | When to reconsider |
| --- | --- | --- |
| Ordered CFG with scalar SSA | Stable value identities and instruction order, with existing region recovery | Keep the simpler chains if merge identities do not remove duplicate work |
| [Sea of Nodes](https://v8.dev/blog/leaving-the-sea-of-nodes) | Flexible scheduling of pure computations. Effect dependencies can encode order | Revisit if global code motion becomes a goal worth reconstructing a schedule and address mapping for |
| [RVSDG](https://arxiv.org/abs/1912.05036v2) | Regions make dependencies across branches and loops explicit | Prototype separately if region recovery becomes the main bottleneck. Measure added predicates on multiple-entry loops and indirect jumps |
| Continuation-passing form | A block can be read as a local function and a jump as a tail call | Use this interpretation to explain block arguments. A separate functional IR would duplicate the CFG and effect mapping |

Several proposals answer different questions and can coexist with any of
those designs.

- **Branch refinement (SSI or extended SSA).** Attach a range to the taken
  edge of an unsigned bounds check. Do not apply it to a sibling path. Add
  split values only when edge facts prove too hard to query.
- **Value-set analysis.** Track bases, offsets and strides to disambiguate
  stores. SSA supplies the values. The abstract domain supplies the proof.
- **[E-graphs](https://arxiv.org/abs/2004.03082).** Try competing rewrites on
  pure fixed-width expressions only. Limit nodes and iterations, require a
  cheaper equivalent result and preserve shared evaluations. A small set of
  direct rules remains the baseline.
- **Declarative facts and rules.** Record derivations for external facts
  and ambiguous targets. Introducing a Datalog runtime or a matcher generator
  requires evidence of duplicated rules and a cost comparison on both JS
  engines.

### Construction is a separate decision

| Builder | Advantage here | Cost to measure |
| --- | --- | --- |
| [Braun et al.](https://pp.ipd.kit.edu/uploads/publikationen/braun13cc.pdf) | Demand-driven reads naturally limit merges to live values. No dominator tree needed for construction | Deep predecessor walks and redundant cyclic merges on irreducible graphs |
| Pruned dominance-frontier placement and renaming | With a complete CFG and known definitions, placement is explicit and easy to check independently | Dominator tree, live-in information and work for storage nobody queries |
| [Ghidra-style staging](https://ghidra.re/ghidra_docs/languages/html/additionalpcode.html) | Introduce storage as evidence improves and associate an indirect effect with its producer | Revisiting earlier decisions after stack or call information changes. This policy works with either builder |

Start with Braun on the recovered CFG. Its basic construction is pruned and
minimal on reducible graphs. Irreducible graphs can require a second pass to
remove redundant cycles. [LoopRecoveryPass](../src/passes/LoopRecoveryPass.ts)
already answers dominance queries with bitsets. It does not expose a dominator
tree or frontiers. Measure the cost of sharing that work before choosing a
second builder. [Go's compiler](https://go.dev/src/cmd/compile/internal/ssagen/phi.go)
uses different algorithms for small and large functions. Its cutoff depends
on its workload and implementation. Establish our own crossover, if any.

### What to borrow from recent work

These are research leads. None of the cited evaluations measures r2dq.

| Work | Idea worth testing | Limit on the conclusion |
| --- | --- | --- |
| [Superset Decompilation](https://arxiv.org/abs/2603.28002) (2026 preprint) | Retain competing source interpretations until later evidence can distinguish them | Its implementation uses Datalog and weighted constraints for x86-64 ELF to C. Its authors report 93% recompilability and 7% test-suite success on coreutils. Measure behavior separately from compilation |
| [IncIDFA](https://www.cse.iitm.ac.in/~krishna/preprints/oopsla25/oopsla25.pdf) (OOPSLA 2025) | Repair affected dataflow after local edits. Compare repaired answers with a fresh solve after both adding and removing definitions | The method assumes monotone iterative analyses. Confirm that each r2dq transfer satisfies the requirements. A one-shot decompilation may have little reuse |
| [Cranelift's acyclic e-graph](https://cfallin.org/blog/2026/04/09/aegraph/) (2026 implementation account) | Keep equivalent pure expressions together while preserving ordered effectful operations | A compiler chooses efficient code. A decompiler needs readable expressions, stable provenance and single evaluation |
| [E-Path](https://arxiv.org/abs/2605.28694) (2026 preprint) | Explore equivalent instruction sequences across a small region of the CFG without committing to the first rewrite | The prototype uses a restricted compiler IR. Require equivalent exits, widths, traps and effect order before extending it to machine code |
| [Optimism in Equality Saturation](https://www.russelarbore.com/PLDI2026_OptimismInEqsat_CameraReady.pdf) (PLDI 2026) | Check convergence and soundness explicitly when combining rewrites and cyclic value analysis | A naive optimistic analysis of cycles can be unsound. Keep the first expression experiment acyclic |
| [SSA without Dominance for Higher-Order Programs](https://arxiv.org/abs/2604.09961) (2026 preprint) | Ask which free values a recovered closure depends on | The motivation is higher-order control. Start with a Swift closure capture example before generalizing to ordinary register flow |

#### Experiment with ambiguity before adding a solver

Consider `x8 = x0 + (x1 << 2)` at machine width. The definition of
`x8` can be certain while its source interpretation remains ambiguous.

| Later evidence | Candidate | What remains to prove |
| --- | --- | --- |
| Arithmetic use only | Integer calculation | Preserve width and wraparound |
| A load through `x8` | Byte address with a scaled offset | Which input contributes the base and which the index |
| A trusted pointer parameter and compatible four-byte accesses | Address of `base[index]` | Element stride, alignment and the source language's pointer rules |

Preserve the distinction between computing an address and reading its
contents. Even a proven array address cannot introduce a new load.
Keep the original value and record each
candidate with its supporting uses and contradictions. Check the actual
access width, the base of a dereference and any trusted prototype. A
pointer-sized addition alone cannot choose the base. If the alternatives
remain tied, retain the conservative output.

Try this in one function with two candidates per ambiguous argument.
Include a case where later evidence disambiguates it, a case with conflicting
uses and a case where the register is reused for an unrelated value. Compare
against [TypePropagator](../src/analysis/TypePropagator.ts) on the same
inputs. Count corrected declarations, incorrect commitments, unresolved
cases and extra casts. Discard the experiment if it merely makes more
outputs compile. The budget of two is a starting point for the trial.

Keep three distinct relationships in the implementation.

- An **incoming value** is selected by a real control-flow edge.
- A **candidate interpretation** is a hypothesis about the source. It may
  be wrong. Never fold a branch based on a candidate's score.
- An **equivalent expression** requires a proof under the machine's width,
  signedness and effect rules. Only then can a cost function choose one.

This distinction lets us try a small part of superset decompilation without
a new IR hierarchy. It also explains why an e-graph cannot simply collect
every plausible type or target as interchangeable alternatives.

## Proposed design

Both prototypes share storage, effects, origin and evidence rules. The
following construction and exit algorithms describe the SSA candidate.


### 1. Values

Give each result a function-local `ValueId`. Identify its producer by block,
instruction ordinal, effect ordinal and result slot. Retain the machine
address for display. Two writes at the same address need distinct identities.
A store need not produce a scalar. A call may produce several results.

Use [block arguments](https://mlir.llvm.org/docs/LangRef/#blocks) as the
only merge notation. A transfer supplies an ordered tuple of incoming values.
`IRBasicBlock.successors` is a set. If two switch arms reach the same block,
preserve their terminator positions when values or facts differ. If lifting
lost that distinction, conservatively join the facts. Never invent an edge
order from set iteration.

Keep expressions on their instructions. Assign IDs to definitions and link
operand occurrences to them. Start with inspectable records and integer
indices. Flattening all expressions or using typed arrays is justified only
by measured allocation or traversal costs.

### 2. Value states

Track the origin of a register or stack value separately from what we know
about its contents. Today `IRExpression | null` and map membership encode
parts of both answers.

#### Where the value comes from

In trial C, each scalar read resolves to one value. Its definition records
the origin.

| State | SSA definition | Example | Rendered as |
| --- | --- | --- | --- |
| **Entry** | `entry(storage)` | Arguments, callee-saved registers, stack pointer at function start | Parameter, or nothing when it is only saved and restored |
| **Defined** | An operation, including a call result from the convention | `x0 = x1 + 8` or `x0` after `bl malloc` | Expression or variable |
| **Opaque** | `opaque(reason, producer, result)` | An unsupported operation or a hardware read | Bind once per dynamic evaluation. Independent reads are distinct |
| **Clobbered** | `clobber(call, storage)` | A volatile register with no modeled result | Preserve the unresolved read and a diagnostic |
| **Merged** | Block argument | Distinct reaching definitions | A variable assigned on incoming edges, or a conditional when safe |

An ABI clobber withdraws the guarantee that a value survived. It does not
prove the bits are undefined, that the program is wrong, or that a particular
value was written. Preserve possible inputs at entry, even for registers
outside the known argument list. Reserve architectural undefined bits for
cases with explicit evidence. Avoid translating either case into an
uninitialized C read that a compiler could optimize arbitrarily.

A merge may include a clobber. Keep the known input on its edge and mark
the uncertain input. Do not select the known input just because it is the
only one expressible in source. Distinguish an unreachable incoming edge
from a reachable edge carrying an unknown value.

Partial registers can mix states too. Writing `al` keeps the upper bits of
`rax`, so the result is `piece(upper of the old rax, new al)` and the two parts
keep their own states. Writing `w0` on AArch64 zero-extends, so all of `x0`
becomes defined.

#### What is known about the contents

A separate lattice records what each SSA value can hold. The first
constant propagation experiment defers small sets and ranges.

| Content | Meaning | Used for |
| --- | --- | --- |
| Not yet computed | The solver hasn't reached it (optimistic start) | Loops converge without losing constants |
| Constant | One exact-width value | Folding, string and global references |
| Small set | Up to N constants, such as `{1, 2}` or several function addresses | Switch selectors, jump tables, indirect call targets |
| Range or stride | Later, from value-set analysis | Array bounds, table sizes |
| Anything | Nothing known | The default for unconstrained entry, opaque and clobbered values |

Distinct producers can both yield `1`. Their merge then has constant
contents even though its origins differ. An opaque result starts unconstrained.

#### Mapping from today's encoding

| Today | Means | New representation |
| --- | --- | --- |
| Register absent, entry proven | Still holds the entry value | `entry(storage)` |
| `IRExpression` | Defined | The defining operation |
| `null` after a join | Multiple | Block argument |
| `null` after a call | Preservation unproven | `clobber(call, storage)` |
| `null` after an unlifted or opaque effect | Unknown | `opaque(reason, producer)` |
| Sentinel keys `" call-clobber"`, `" opaque-clobber"` | Patches for the cases above | Removed |

Build these states from transfers and edges. A snapshot containing just
`null` cannot tell us which case produced it. Missing memory entries do
not prove a known initial value.

#### Facts from outside the binary

radare2 supplies configured global pointers through `anal.gp` and `anal.gp2`.
Treat values from `anal.roregs` as entry assumptions unless the architecture
guarantees invariance. A debugger session can stop at a breakpoint and
dump the registers and memory, r2frida can hook a function and record its
arguments and results, and a trace can record which targets an indirect branch
reached. Each of these sources tells r2dq about contents, never about where a
value comes from. A debugger sample after a call describes that execution. It
does not prove preservation across the call.

A fact record carries five fields.

| Field | Meaning |
| --- | --- |
| Storage | A register, a memory range with its width, or a function's argument or result slot from the convention |
| Scope | The whole program, one function, an address range, before or after one instruction, function entry, or function return |
| Strength | An assumption that holds on every path, or an observation from some executions |
| Values | One constant or a set of samples, each with its width, the containing module and the module base when it was taken |
| Source | `anal.gp`, `anal.roregs`, a user hint, the debugger, r2frida, a trace or ESIL emulation, plus the session it came from |

Strength determines how a fact can be used.

| Strength | Examples | May fold constants and remove branches | May add edges or names | Rendered as |
| --- | --- | --- | --- | --- |
| **Assumption** | `anal.gp` on MIPS, `anal.roregs`, the Dart pool pointer, a user hint, a segment base | Yes, with the source recorded | Yes | The symbol the value reaches, and a note in the function header |
| **Observation** | Debugger registers, r2frida arguments and results, branch traces, ESIL emulation | No | Candidate targets, vtables and strings marked as observed | A comment with the samples and their source |

An observation shows what one run did. Folding it into a constant would delete
the paths that run never took, so the output would no longer describe the
binary. It is still the best evidence for an indirect call target, the class
behind a vtable or the string held in a heap buffer. ESIL emulation counts as an
observation, because it follows one path from guessed inputs.

Keep the evidence behind each conclusion.

| Contents | Proven by analysis | Assumed | Observed |
| --- | --- | --- | --- |
| Constant | Fold | Fold, keep the source | Annotate |
| Small set | Switch and target recovery | Same | Candidate targets, marked |
| Anything | Default | — | — |

Solving keeps the three apart. An assumption seeds the constant propagation
solver like a proven constant and spreads through operations. An observation
never enters the solver. It stays attached to the SSA value at its program
point. Report conflicting evidence. Retract a contradicted assumption
and recompute any dependent folds. Check sample scope, build and address
mapping before comparing observations. A sample alone cannot override
an independent proof or remove a feasible edge.

Assumptions attach to SSA values, not to register names. `anal.gp` becomes the
contents of `entry(gp)`. If a MIPS PIC function recomputes `gp` from `t9` in its
prologue, later reads see the new definition. Its contents come from the
convention fact that `t9` holds the function's own address on entry. The
assumption stays on the entry value, and the two can be checked against each
other. Program-wide register facts are only a shorthand for "the entry value of
every function, and every definition the ABI says restores it".

Runtime values need rebasing before they mean anything statically. A pointer
recorded under ASLR is stored as module plus offset and mapped to the address in
the file r2dq is reading. Keep unmatched samples for diagnostics only.
Normalize a tagged pointer only when the architecture adapter knows how to
interpret it. Preserve the raw sample for display.

Memory facts follow the same rules. Bytes from a read-only section
are candidates for folding only after checking mapping, relocations and
possible writes. A region marked constant by the user is assumed. A memory dump from
a debugger is observed and belongs to one moment. It can name what a pointer
referred to, but it cannot replace a load, because another store may run first.

### 3. Construction

1. Index ordered writes by [storage](../src/ir/Storage.ts). Resolve a read
   against the last covering write before it in the block. Use the architecture
   adapter to combine partial writes, extract register views and apply zero
   extension. A width match alone cannot establish storage identity.
2. On a miss, read the predecessor exits. Install a provisional block argument
   *before* following a backedge. Include a synthetic invocation edge when
   the function entry is also a loop header. Use an explicit worklist to
   avoid exhausting the JS call stack on long chains.
3. Seal a block when all its incoming transfers are known. With a complete
   CFG this can happen immediately. Keep unreachable components separate.
   An unresolved incoming transfer requires conservative input, never a
   guessed function argument.
4. Replace a merge by its sole distinct non-self input when one exists.
   Revisit dependent merges. A cycle without an external definition supplies
   no constant. Check cycles of mutually dependent arguments separately.
5. Freeze the result for this IR revision. A CFG edit, storage rewrite or
   revised call summary invalidates affected answers. Initially rebuild
   the function on invalidation. Incremental repair needs a measured benefit.

For example, a single-block loop beginning at function entry can read its
own previous result. A recursive builder that reads the predecessor first
will never finish.

```text
invoke:     jump header(entry(w0))
header(i):  next = add32(i, 1)
            branch again, header(next), exit(next)
exit(r):    return r
```

Here `r` can be replaced by `next`. The two inputs to `i` are distinct.
The loop's static definition of `next` executes once per iteration.

### 4. Effects

Start with register SSA and existing ordered memory effects. If clients
need to follow memory across blocks, introduce one conservative version
chain following the [MemorySSA distinction between uses and definitions](https://llvm.org/docs/MemorySSA.html).

| Operation | Value and ordering rule |
| --- | --- |
| Ordinary load | Reads the current version and produces a scalar. Keep its program point if it might fault |
| Store or possibly writing call | Consumes the current version and produces a new one. Preserve the possibility of aliasing |
| Join | Merge incoming versions. The merge alone cannot identify the store supplying a particular byte |
| Volatile, atomic, device or opaque effect | Keep execution order and multiplicity. Treat unmodeled ordering as a barrier |
| Guarded call | Apply results, clobbers and memory changes only on the executing path. The other path passes its inputs through |
| Throwing operation | Model normal and exceptional exits separately. A normal result cannot be read on the exceptional edge |

For `v = load(p); store(q, 4); use(v)`, the last instruction uses the saved
value. Substituting a fresh load requires proof that `q` cannot change the
bytes, and that replaying the read is safe. Equal memory versions alone do
not authorize moving a faulting read or duplicating a hardware read.

Promote a stack slot only with a stable frame-relative address, a known
byte range, compatible overlapping accesses and evidence that no other
access can change it unseen. Passing its address to an unknown call breaks
that proof. Keep address-taken or partially overwritten slots in memory
until alias analysis can account for them. A named global remains memory
unless the same proof holds.

Use the existing call effect and preservation rules. Read arguments before
clobbers and install explicit results on the returning path. Preserve the
difference between an absent `conditionalCall` and an unknown predicate.
Do not speculate a call by putting its result in an eager select. Packet
reads must see the correct pre-commit values. Defer unsupported timing and
lane effects to the architecture adapter.

### 5. Passes on SSA

- First migrate a read-only consumer. The new lookup supplies the producer.
  The ABI still determines argument slots and the adapter interprets flags.
- Then try sparse conditional constant propagation with exact-width integers.
  Track executable edges separately from contents. Merge only executable
  inputs. A yet-unvisited edge is insufficient evidence to delete a branch
  before convergence. Start with constants and an unconstrained state.
- Propagate copies and eliminate dead results only when effects permit it.
  An unused result can still belong to an observable call. Delay value
  numbering, range domains and generated rewrite rules until a concrete
  case needs them.

### 6. Leaving SSA

Treat source-variable recovery as a separate consumer. A physical register
can hold several unrelated values. The same source variable can move from a
register to a stack slot. Use liveness, widths, compatible `TypeInfo` facts,
storage and variable metadata to rank merges. Never merge simultaneously
live values that can differ.

A block argument induces an assignment on each incoming edge. Copies on
one edge happen in parallel. For the backedge `loop(b, a)` into `loop(a, b)`,
sequentially emitting `a = b; b = a` loses the old `a`. Break the cycle with
a temporary or use a tuple assignment with simultaneous evaluation.
If the source branches and the destination has multiple predecessors,
place the copies in an edge-specific block or equivalent structured arm.
Putting them unconditionally at either end changes other paths.
See [Boissinot et al.](https://bernsteinbear.com/assets/img/boissinot-out-ssa.pdf).

Coalesce safe copies first. Keep effectful producers bound exactly once.
A merge can become a conditional expression only when the recovered
condition selects those edges and the target evaluates the chosen arm
with the same effects. Keep region selection in the structurer.

### 7. Views and checks

- Preserve the current script view of the IR. Materialize legacy snapshots
  on demand for migrating consumers. A legacy query for a nontrivial merge
  still receives `null`. It must never choose one incoming definition.
  Editing an exposed map must not mutate the analysis.
- Check dominance at each use, order within a block and availability of
  edge operands at the predecessor exit. Verify tuple arity, widths,
  register slices and the absence of unresolved provisional arguments.
- Print the definition, incoming edge, producer address and clobber reason
  for a selected use. Keep this optional so debugging does not force
  materialization of every snapshot.

## Design rules

- Keep one authoritative instruction stream. Rebuild derived answers after
  mutations and share the existing effect and storage queries.
- Use [TypeInfo](redesign.md#type-1--one-type-value) for the interpretation
  of bits. Keep value identity, possible contents and source naming separate.
  A type refinement alone must not create another machine definition.
- Introduce no public analysis interface during the comparison. A winning
  query should replace at least two private implementations before it
  becomes shared infrastructure.
- Keep unknown effects conservative. On a budget limit, missing incoming
  transfer or unsupported storage overlap, return an explicit unresolved
  result. Never expose a partially solved answer as proof.

## Risks and mitigations

| Failure mode | Required counterexample or check |
| --- | --- |
| One query walks almost the whole function repeatedly | Measure visited block and storage pairs, including failed queries and backedges |
| A summary cache grows into a second IR | Count retained dependencies and duplicated instructions. If every join has a reusable ID and cyclic operands, evaluate it as lazy SSA |
| A cheaper output loses behavior | Compare returns, ordered effects and faulting paths. Count extra or missing calls |
| A solver guesses source intent | Keep a tie unresolved. Reverse candidate and predecessor order and require the same result |
| A rewrite invalidates an answer | Compare against a fresh build after deleting a write, adding a backedge and changing a call summary |
| A hint crosses a redefinition | Recompute `gp` after entry. No later read may inherit the entry assumption through that write |

## Migration

**First trial completed.** The [ARM64 fixture](../test/value-trial/pair.c)
lost the pair in the call snapshot and retained it in predecessor exits.
The [measurements and source round trip](value-trial.md) separate this
query limitation from return-tail duplication. No production query changed.
The remainder of this section describes the broader adoption tests.

### How much of the function needs a value graph?

Run the following alternatives offline on identical lifted inputs. Keep the
same CFG, ABI, effect transfer rules and type facts. Do not run competing
engines in a normal `pdq` invocation.

| Trial | Implementation | What would favor it |
| --- | --- | --- |
| A. Current pass | Instrument snapshots and existing queries, including unresolved results | No actionable loss at joins, or fixing a transfer rule removes the loss |
| B. Demand-driven block summaries | Index ordered writes, register slices and barriers per block. Query only the storage a consumer reads. Return edge-labeled alternatives where needed | Few queried reads, short dependency walks, little reuse beyond a single join |
| C. Pruned register SSA | Use the same write index. Give live joins block arguments and record uses. Keep memory on the current path | Repeated consumers share merges across joins and loops, remove scans and recover more values at acceptable cost |

For B, start at a read and search its block's index. On a miss, enqueue
the incoming edges and memoize each demanded block exit and storage slice
for this revision and policy. Solve cycles with a worklist to a fixed point.
Keep the immediate incoming edge on each answer. Avoid enumerating entire
paths. Return unresolved if the requested correlation cannot be retained
within budget. Do not build use lists or synthetic merge definitions.
If C can answer a query that B cannot, retain the smallest reproducer.

For C, use the same test queries. In the first trial produce a trace of
definitions, incoming tuples and unresolved reasons. Leave output
unchanged. Then migrate one argument query and one condition query behind
a test switch. Keep raw SSA values out of the renderers. Only measure
source quality after both candidates feed the same recovery code.

### Separate the cost of indexing from the cost of SSA

Run B and C first on one read, then on all argument and flag reads in the
same function. Record both time to the first answer and total time. A fast
first lookup matters for an interactive query. Recovering a complete
function in several languages rewards reuse. Include the cost of building
the index in both totals. Repeat after changing a single call summary and
after removing one predecessor. Compare each answer to a fresh analysis.

One useful discriminator is a loop that rotates two arguments, followed
by two calls using the final pair. Preserve the pair across the first
call using explicit saved values. B may need to widen its sets at the
backedge. C can retain the recurrence as two linked block arguments, but
still needs a consumer that understands it. Score the actual recovered
argument pair, including the zero-iteration path. Counting merge nodes
would give C credit for a result it might never deliver.

### Fixtures and measurements

| Fixture | What must hold |
| --- | --- |
| [Call result diamond](../test/call-result-join-test.ts) and the two-argument diamond above | Keep paired inputs on each edge. Evaluate a shared producer once |
| [Entry restoration](../test/entry-restore-join-test.ts) and [register returns](../test/register-returns-test.ts) | Distinguish an entry value, a clobber and a restored value under each call policy |
| [Reaching definitions](../test/reaching-defs-test.ts) and [storage](../test/storage-test.ts) | Partial writes preserve untouched bits. A possible overlap blocks replay of a saved load |
| [Packet](../test/packet-test.ts) and [SIMT](../test/simt-test.ts) | Preserve guarded writes and calls, including unknown guards and both slot orders |
| [Loops](../test/loop-recovery-test.ts) plus new self-loop, two-entry loop and swap cases | Terminate, retain invocation input, preserve simultaneous copies and agree under block reordering |
| [Call sites](../test/callsite-analyzer-test.ts) and [conditions](../test/condition-recovery-test.ts) | Never cross an intervening clobber to choose an earlier write or stale flags |

Use synchronized inputs for small leaf functions, long straight-line blocks,
diamonds, loops and large real functions. Pin the binary, function address,
r2 version, options and runtime. Measure lifting, analysis, queries and
rendering separately. Report cold and warm runs, median and tail latency,
peak memory, map captures, unique queried definitions, repeated visits,
budget exits and rebuilds by reason. Run one engine at a time. Compare
QuickJS and JavaScriptCore independently. Never infer speed from LOC alone.

For correctness, compare against known expected values and effects. The
existing pass is a baseline and can itself be wrong. Borrow the CFG and path
generation approach from [FuzzFlesh](https://drops.dagstuhl.de/entities/document/10.4230/LIPIcs.ECOOP.2025.13)
for small generated cases. Start with hand-written diamonds and backedges,
vary edge order and reduce any disagreement to a permanent fixture.
Use source roundtrips for behavior, then count raw registers, temporaries,
casts and duplicated calls. Report gotos separately.

### Adoption and stop conditions

1. **Keep A** if the failures disappear with transfer fixes or neither
   experiment improves a real consumer. Publish the negative result.
2. **Choose B** if it matches C on required answers, behavior and cost
   with less code. Prefer the smaller maintenance burden on a tie.
3. **Choose C** if stable merge identities explain a repeatable advantage
   over B in multiple consumers. Record the exact scans removed, net source
   LOC and any latency or memory tradeoff. Set resource limits from baseline
   measurements before comparing results. Reject unexplained behavioral
   differences, stale answers or silent budget failures.
4. **Stage further changes independently.** Evaluate stack promotion,
   memory versions, incremental repair and alternative expression selection
   one at a time. Retire old snapshots only when clients no longer need
   them. AST rewrites can introduce new variables, so keep AST liveness
   until its remaining responsibilities have an equivalent replacement.

[FACTS-1](redesign.md#p2--dataflow-and-representation) now checks entry
availability on the existing CFG. Keep the [version 1 format](facts.md)
stable across trials. Use the same input to compare which reads retain an
assumption, which conflicts are reported and whether every observed target
remains advisory. The wider scopes and solver behavior above remain proposals.

## AOT recovery at calls and returns

A useful question for a language adapter is “Which value reached this
operation, and can I still name it here?” Knowing the current contents of
the source register answers only half of that question.

### Evidence from three paths

| Case | What survived analysis | What the consumer can do |
| --- | --- | --- |
| Swift ARM64 optional integer at a shared return | The entry snapshot contains x1 when incoming paths agree on the tag. | Seed the existing local scan from that operation. Keep x0 live for a present value. Require proof at every exit before editing any exit. |
| Android first, Dart 3.4, _FutureListener.handleWhenComplete at 0x7951c | The call snapshot has 64-bit words at x15 offsets 0, 8 and 16. The frame reservation precedes the block that stores them. | Recover the verified callback field. Keep the remaining argument list unresolved until both producer identity and argument roles are proved. |
| Swift closure, Objective-C block or Vala delegate | CallableCallFact separates the source callee and visible arguments from code and context evidence. | Emit the invocation once. A typed callback parameter alone cannot identify a body to expand. |

The Dart example distinguishes three failure modes. The local scan starts
after the stack check and sees no push. Reading snapshotWords instead finds
all three stores. But the word at offset 8 contains a load through x0, and x0
changed from the result object to the callback before the call. Replaying
that load at the call would select a field on the wrong object. Finally,
_RootZone.run reads an argument descriptor through x4. The plugin can
synthesize a receiver-only signature when FunctionType is missing. Neither
the number of stores nor that fallback signature establishes source arity.

### Decisions and next experiments

1. **Reuse operation snapshots for agreed values.** Use snapshotBefore on the
   actual instruction, including when several operations share an address.
   The Swift diamond tests exercise equal, different and missing definitions,
   local replacement and call clobbering. This case needed no new CFG solver.
   Retain the local path when reaching definitions are disabled.
2. **Preserve the producer of a saved word.** Prototype an optional record
   beside the existing memory definition. Identify the defining operation
   and effect index, the byte range and the operand definitions at that
   point. Start with fixed private stack slots. Invalidate overlapping
   writes and escaped storage. At joins keep an agreed constant or the same
   producer on every edge. Otherwise return unknown. Reuse an existing
   binding or materialize once at the original read when a base changes.
   Never move a load across a possible write or duplicate a call.
3. **Separate physical layout from source arguments.** Let each ABI describe
   ordered locations and roles, including hidden type vectors, receiver,
   context, payload and tag. Use the same producer query for each location.
   Require a complete group before hiding operands. For Dart compare x4
   descriptor evidence with an exact FunctionType and distinguish inferred
   signatures upstream. For Swift keep floating and integer banks distinct
   and preserve a common producer for both String words.
4. **Keep invocation and expansion independent.** The default
   `pdqe.lift.callables=true` recovers proved indirect invocations.
   `pdqe.inline=true` separately enables expansion of eligible direct targets
   marked with `afia+ inline`. A future indirect expansion needs one exact
   target on all incoming edges, a matching ABI, and bindings for every
   captured or hidden input. Start with a capture-free function pointer.
   Keep the existing recursion, side effect and unbound-register checks.
   A block invoke address alone says nothing about captured values.

### How to compare the experiments

Replay identical IR with the current code, snapshot-only queries and the
producer prototype. Count complete calls and returns, stale reads, dropped
effects, duplicate evaluations and incorrect hidden arguments. Include a
case where x0 is overwritten, one with an intervening aliasing write, one
with two possible closure contexts and one with conflicting optional tags.
A wrong rewrite rejects a candidate even if more functions look readable.
Compare median runtime, peak retained facts, instructions visited per
query and net production lines after deleting replaced scans. Measure
plugin extraction separately. Promote the producer record only when it
recovers a second ABI case or replaces an existing independent analysis.

## References

- [Land ahoy: leaving the Sea of Nodes (V8)](https://v8.dev/blog/leaving-the-sea-of-nodes)
- Braun et al., Simple and Efficient Construction of SSA Form, CC 2013:
  [project page](https://compilers.cs.uni-saarland.de/projects/ssaconstr/),
  [PDF](https://pp.ipd.kit.edu/uploads/publikationen/braun13cc.pdf),
  [CS 6120 notes](https://www.cs.cornell.edu/courses/cs6120/2025sp/blog/efficient-ssa/)
- Ghidra:
  [Heritage class](https://ghidradocs.com/11.4_PUBLIC/docs/DecompilerDoxygen/html/classghidra_1_1Heritage.html),
  [NCC Group on decompiler internals](https://www.nccgroup.com/research/earlyremoval-in-the-conservatory-with-the-wrench-exploring-ghidra-s-decompiler-internals-to-make-automatic-p-code-analysis-scripts/)
- [Van Emmerik, Static Single Assignment for Decompilation (2007)](https://yurichev.com/mirrors/vanEmmerik_ssa.pdf)
- [RVSDG: An Intermediate Representation for Optimizing Compilers](https://arxiv.org/abs/1912.05036v2)
- [Bahmann et al., Perfect Reconstructability of Control Flow from Demand Dependence Graphs](https://research.google/pubs/perfect-reconstructability-of-control-flow-from-demand-dependence-graphs/)
- Cranelift aegraph:
  [Fallin, 2026](https://www.cfallin.org/blog/2026/04/09/aegraph),
  [EGRAPHS 2023 slides](https://cfallin.org/pubs/egraphs2023_aegraphs_slides.pdf),
  [Bytecode Alliance RFC #27](https://github.com/bytecodealliance/rfcs/pull/27)
- [egg: Fast and Extensible Equality Saturation](https://cacm.acm.org/research-highlights/egg-fast-and-extensible-equality-saturation/)
- [There and Back Again: A Netlist's Tale with Much Egraphin' (LATTE '24)](https://arxiv.org/pdf/2404.00786)
- [SaMBA: Increasing Mixed Boolean-Arithmetic Complexity](https://eprints.cs.univie.ac.at/8730/1/2026_samba.pdf)
- angr:
  [SAILR (USENIX Security 2024)](https://www.usenix.org/conference/usenixsecurity24/presentation/basque),
  [decompiler API](https://api.angr.io/en/latest/api/angr.analyses.decompiler.html),
  [variable recovery internals](https://bluesadi.github.io/2024/04/27/VariableRecovery-Internals-in-angr)
- Hex-Rays:
  [mbl_graph_t (use-def chains)](https://cpp.docs.hex-rays.com/classmbl__graph__t.html),
  [graph_chains_t](https://hex-rays.com/products/decompiler/manual/sdk/classgraph__chains__t.shtml)
- [LLVM MemorySSA](https://llvm.org/docs/MemorySSA.html)
- [Binary Ninja MLIL API (unofficial mirror)](https://www.mintlify.com/Vector35/binaryninja-api/api/python/mediumlevelil)
- Boissinot et al., Revisiting Out-of-SSA Translation for Correctness, Code
  Quality, and Efficiency, CGO 2009
- Chow et al., Effective Representation of Aliases and Indirect Memory
  Operations in SSA Form (HSSA), CC 1996
- Balakrishnan and Reps, WYSINWYX: What You See Is Not What You eXecute, TOPLAS
  2010
