# RFC: SSA-based value representation for r2dq

- Status: draft
- Date: 2026-12-20
- Scope: the IR value model and dataflow between lifting and structuring

## Summary

Keep the control-flow graph (CFG) and the per-instruction expression trees, and
build an SSA view on top. Construct it incrementally with Braun's algorithm, in
stages like Ghidra. Write merges as block arguments instead of phi nodes. Thread
one memory/effect token through stores and calls.

Most of the output-quality gain comes from the step that leaves SSA: merging
values into named variables. Sea of Nodes, RVSDG and e-graphs are rejected as
the main representation. E-graphs remain a candidate for a later expression
simplifier.

Decompilers do have specific problems with SSA (partial registers, unknown stack
slots, unknown call effects, copies when leaving SSA). Each has a known fix,
listed in [Risks and mitigations](#risks-and-mitigations).

## Current state

There are two layers, and neither is SSA.

1. **The IR is a tree per instruction, inside a CFG.** Each `IRInstruction`
   holds an expression tree lifted from ESIL (for example `Assign(x0, x1 + 8)`)
   inside `IRBasicBlock`s ([IR.ts](../src/ir/IR.ts)). This is the same family as
   VEX statements or Hex-Rays microcode.
2. **Dataflow is a full table at every instruction.**
   - `ReachingDefsPass` and
     [DefinitionState.ts](../src/passes/DefinitionState.ts) compute, before each
     instruction,
     `Snapshot = { regs: Map<string, IRExpression | null>, mem: Map<Slot, …> }`.
   - Each register or stack slot maps to the single expression that defines it,
     or `null` when unknown.
   - When two paths disagree at a join, the value becomes `null`. There is no
     way to say "this is a value merged from two paths". The output then falls
     back to the physical register name.
   - Consumers rebuild use-def information with windowed backward scans:
     `CallArgRecovery.ts:488` scans up to 500 instructions back, and
     `ConditionRecovery.ts:776` picks the nearest compare by address.
   - `PrologueEpilogueFilter` re-runs liveness by variable name on the AST.
   - Reaching definitions can run up to 4 times per function
     (`Decompiler.ts:151`, `GoRecovery.ts:113,259`, `RegisterReturns.ts:82`).

### Observed effect

Measured on macOS arm64 `/bin/ls` `main` with radare2 6.2.7 (December 2026):

| Metric                                               |                           Value |
| ---------------------------------------------------- | ------------------------------: |
| Lines of output                                      |                             774 |
| `goto` statements                                    |                              64 |
| Lines naming raw registers (`x0`, `x8`, `w10`, `sp`) |                             409 |
| `pdq` time for `main`                                | about 3.0 s (`aaa` takes 0.5 s) |

Typical symptoms:

```c
sp = (sp - 96);              // frame code leaks into output
int64_t var_20h_2 = x24;
x8 = 1;
x9 = &global_DATA0;          // dead store
*((uint32_t *)(global_0x10000c02c)) = x8;
x16 = (x0 - 37);
switch (x16) {               // selector bias not folded
```

Without SSA there is no copy propagation and no merging of values into
variables, so registers, dead stores and frame arithmetic survive into the
output.

## Alternatives considered

| Approach                                                                  | Used by                                                                                              | Good for a decompiler                                                                                                                  | Bad for a decompiler                                                                                                                                    | Fit for r2dq                                                       |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Current:** expression trees plus full per-instruction definition tables | r2dq                                                                                                 | Simple, and easy to inspect per instruction                                                                                            | Merged values become unknown; memory grows with instructions × live values; ran up to 4 times per function; no use lists, so backward scans             | Keep only as a temporary bridge                                    |
| **Use-def / def-use chains on non-SSA IR**                                | Hex-Rays microcode (its SDK exposes ud/du chains)                                                    | No phis and no exit-from-SSA step; works on raw machine storage; proven in a top-tier product                                          | Chains go stale after every rewrite and must be recomputed; a definition maps to many uses, so propagation is fiddly; no sparse algorithms such as SCCP | Workable, but you rebuild chains forever                           |
| **Classic SSA** (Cytron: dominance frontiers plus phis)                   | Boomerang (Van Emmerik's thesis), RetDec via LLVM, Binary Ninja's SSA forms, angr's `Ssailification` | One definition per value, so propagation, dead-code removal and constant folding are trivial; well understood                          | Needs all storage known up front; partial registers and stack aliasing are awkward; exiting SSA can create copy-heavy output                            | Good core, but construction needs the next two rows                |
| **Incremental "heritage" SSA** (per storage class, with guard ops)        | Ghidra (`Heritage`, `INDIRECT` ops after calls)                                                      | Built for binaries: registers first, stack slots once the stack pointer is known, unknown call effects made explicit                   | Complex engine; repeated passes; hard to debug                                                                                                          | Strongest model for staging and call effects                       |
| **On-the-fly SSA** (Braun et al., CC 2013)                                | libFirm, MIR JIT, SPIR-V-Tools                                                                       | No dominator tree needed; minimal SSA; constants and copies can be folded while building                                               | Needs care on irreducible graphs (the paper covers it)                                                                                                  | Ideal way to build it, especially in JavaScript                    |
| **Block arguments instead of phis**                                       | MLIR, Cranelift, Swift SIL                                                                           | Values can differ per edge; easier to check and print; same meaning as phis                                                            | Notation only; just as hard to exit                                                                                                                     | Recommended notation                                               |
| **Memory SSA / HSSA** (versioned memory)                                  | LLVM MemorySSA, Chow et al. 1996                                                                     | Loads and stores get use-def links; alias information can sharpen later                                                                | Full alias precision is expensive; may-alias merges hide facts                                                                                          | Use a "lite" version: one memory token, with stack slots split out |
| **SSI / e-SSA** (split values at branches)                                | ABCD bounds-check removal, range analysis                                                            | Carries branch facts ("x > 5 on this edge"): useful for switch biases, `if` conditions and bounds                                      | Many extra nodes                                                                                                                                        | Later, only for condition facts                                    |
| **Sea of Nodes**                                                          | HotSpot C2, Graal; V8 TurboFan until recently                                                        | Strong global optimisation                                                                                                             | Loses statement order, and a decompiler must keep effect order; V8 moved off it to a CFG-based IR (Turboshaft), citing debugging and maintenance cost   | Reject                                                             |
| **RVSDG / VSDG** (structured data-dependence regions)                     | jlm research compiler; Bahmann et al. 2015                                                           | Control flow is always structured (no gotos by design), and there is a proof that original control flow can be rebuilt                 | Building it from an arbitrary CFG inserts predicate variables, similar to r2dq's state-machine goto removal; no decompiler uses it; a total rewrite     | Research only                                                      |
| **E-graphs** (equality saturation)                                        | egg; Cranelift's acyclic variant inside an SSA CFG                                                   | Declarative rewrites with no ordering problems; would fit the many expression heuristics (idioms, obfuscated arithmetic, bias folding) | Choosing the best expression is expensive; effects need special handling; none found used in a binary decompiler                                        | Later, as a local simplifier inside this design                    |
| **Functional IR (CPS / ANF)**                                             | MLton, SML/NJ; "SSA is functional programming" (Appel)                                               | Clean semantics, equivalent to SSA                                                                                                     | Unnatural for machine registers, flags and memory; no decompiler tooling                                                                                | Reject                                                             |
| **Datalog facts**                                                         | ddisasm (Soufflé), Doop                                                                              | Rules are declarative and order-independent; the "why" of a fact is traceable                                                          | Needs a Datalog engine in r2's JS VM; poor at rewriting; tens of thousands of lines to port                                                             | Borrow the idea of rules, not the engine                           |
| **Value-set analysis** (abstract interpretation)                          | WYSINWYX, CodeSurfer/x86                                                                             | Sound answers about memory and aliasing, and escaped stack addresses                                                                   | Expensive; an analysis, not a representation                                                                                                            | Complement to SSA for escape and alias questions                   |

### Lessons from JIT compilers

- **V8 (Turboshaft):** use a CFG plus SSA. Effect order is too important to give
  up, and a floating graph is hard to debug.
- **Cranelift and MLIR:** use block arguments, and put the expression simplifier
  on top of SSA rather than in place of it.
- **LuaJIT:** store values in compact integer-indexed arrays instead of
  per-instruction `Map` copies. This matters in QuickJS and JavaScriptCore.
- **Go compiler and Cranelift ISLE:** write peephole rewrites as declarative
  rule files and generate the matchers, instead of hand-written pattern code.

## Proposed design

### 1. Values

- Every operation in a block gets a `ValueId` and keeps the address it came
  from, for line mapping and diagnostics.
- The ESIL expression trees are flattened into these operations; the trees
  remain the lifting output.
- Blocks take arguments; each predecessor passes one value per argument.
- Value data lives in typed arrays indexed by `ValueId` (opcode, width,
  operands, block, address), not in per-instruction maps.

### 2. Value states

A register or stack slot at a program point needs two separate answers: where
its value comes from, and what is known about its contents. Today both are
squeezed into `IRExpression | null`.

#### Where the value comes from

Every read resolves to exactly one SSA value. The kind of that value's
definition says what it means:

| State         | SSA definition                                            | Example                                                                                                                  | Rendered as                                                                         |
| ------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| **Entry**     | `entry(storage)`                                          | Arguments, callee-saved registers, stack pointer at function start                                                       | Parameter, or nothing when it is only saved and restored                            |
| **Defined**   | An operation, including a call result from the convention | `x0 = x1 + 8`; `x0` after `bl malloc`                                                                                    | Expression or variable                                                              |
| **Unknown**   | `opaque(reason, producer)`                                | Unlifted ESIL, hardware reads, calls whose convention is unknown                                                         | A named value with a diagnostic; two reads of the same opaque value are still equal |
| **Undefined** | `undef(storage)`                                          | Caller-saved registers after a call with a known convention; non-argument scratch registers at entry; flags after a call | Uninitialized variable plus a diagnostic, never folded                              |
| **Multiple**  | Block argument                                            | `x0 = c ? 1 : 2` reaching a join                                                                                         | A variable assigned on each path, or a ternary                                      |

Unknown and undefined are different. Unknown means a value exists but r2dq
cannot describe it. Undefined means the ABI or the architecture says the storage
holds nothing meaningful, so a read is a lifting bug or a bug in the original
program. Neither is folded as a constant. Unlike LLVM's `undef`, which a
compiler may choose to treat as any value, the decompiler must show the read.

A merge is not unknown. Today, two different definitions meeting at a join
become `null` ([ReachingDefsPass.ts](../src/passes/ReachingDefsPass.ts)
`mergeMaps`). That throws away the fact that a new variable starts there, which
is why the output falls back to register names. A block argument keeps both
incoming values and gives the merge an identity.

A merge can mix states. If one incoming value is undefined, the merged variable
is "maybe uninitialized": it is declared without an initializer and gets a
diagnostic.

Partial registers can mix states too. Writing `al` keeps the upper bits of
`rax`, so the result is `piece(upper of the old rax, new al)` and the two parts
keep their own states. Writing `w0` on AArch64 zero-extends, so all of `x0`
becomes defined.

#### What is known about the contents

A separate lattice, computed by sparse conditional constant propagation, records
what each SSA value can hold:

| Content          | Meaning                                                           | Used for                                             |
| ---------------- | ----------------------------------------------------------------- | ---------------------------------------------------- |
| Not yet computed | The solver hasn't reached it (optimistic start)                   | Loops converge without losing constants              |
| Constant         | One exact-width value                                             | Folding, string and global references                |
| Small set        | Up to N constants, such as `{1, 2}` or several function addresses | Switch selectors, jump tables, indirect call targets |
| Range or stride  | Later, from value-set analysis                                    | Array bounds, table sizes                            |
| Anything         | Nothing known                                                     | The default for entry, unknown and undefined values  |

The two answers are independent. A block argument whose inputs are both `1` is a
merge whose contents are the constant `1`. An opaque value always has "anything"
as its contents.

#### Mapping from today's encoding

| Today                                                | Means                       | New representation                  |
| ---------------------------------------------------- | --------------------------- | ----------------------------------- |
| Key absent                                           | Still holds the entry value | `entry(storage)`                    |
| `IRExpression`                                       | Defined                     | The defining operation              |
| `null` after a join                                  | Multiple                    | Block argument                      |
| `null` after a call                                  | Undefined (caller-saved)    | `undef(storage)` clobber definition |
| `null` after an unlifted or opaque effect            | Unknown                     | `opaque(reason, producer)`          |
| Sentinel keys `" call-clobber"`, `" opaque-clobber"` | Patches for the cases above | Removed                             |

The same states apply to stack slots and to the memory token.

#### Facts from outside the binary

Analysis alone proves only part of what a function holds. radare2 already knows
more: `anal.gp` and `anal.gp2` hold the global pointers, and `anal.roregs` names
registers that never change. A debugger session can stop at a breakpoint and
dump the registers and memory, r2frida can hook a function and record its
arguments and results, and a trace can record which targets an indirect branch
reached. Each of these sources tells r2dq about contents, never about where a
value comes from. A fact does not turn an undefined register into a defined one.
A debugger can read a value from a caller-saved register after a call, but the
value is still garbage.

Every fact is one record:

| Field    | Meaning                                                                                                                |
| -------- | ---------------------------------------------------------------------------------------------------------------------- |
| Storage  | A register, a memory range with its width, or a function's argument or result slot from the convention                 |
| Scope    | The whole program, one function, an address range, before or after one instruction, function entry, or function return |
| Strength | An assumption that holds on every path, or an observation from some executions                                         |
| Values   | One constant or a set of samples, each with its width, the containing module and the module base when it was taken     |
| Source   | `anal.gp`, `anal.roregs`, a user hint, the debugger, r2frida, a trace or ESIL emulation, plus the session it came from |

The two strengths do different jobs:

| Strength        | Examples                                                                             | May fold constants and remove branches | May add edges or names                                        | Rendered as                                                     |
| --------------- | ------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| **Assumption**  | `anal.gp` on MIPS, `anal.roregs`, the Dart pool pointer, a user hint, a segment base | Yes, with the source recorded          | Yes                                                           | The symbol the value reaches, and a note in the function header |
| **Observation** | Debugger registers, r2frida arguments and results, branch traces, ESIL emulation     | No                                     | Yes, marked as observed: call targets, vtables, string values | A comment with the samples and their source                     |

An observation shows what one run did. Folding it into a constant would delete
the paths that run never took, so the output would no longer describe the
binary. It is still the best evidence for an indirect call target, the class
behind a vtable or the string held in a heap buffer. ESIL emulation counts as an
observation, because it follows one path from guessed inputs.

The contents lattice records where its answer comes from:

| Contents  | Proven by analysis         | Assumed               | Observed                  |
| --------- | -------------------------- | --------------------- | ------------------------- |
| Constant  | Fold                       | Fold, keep the source | Annotate                  |
| Small set | Switch and target recovery | Same                  | Candidate targets, marked |
| Anything  | Default                    | —                     | —                         |

Solving keeps the three apart. An assumption seeds the constant propagation
solver like a proven constant and spreads through operations. An observation
never enters the solver; it stays attached to the SSA value at its program
point. When the solver proves a constant that disagrees with an assumption or
with every observed sample, the decompiler reports the conflict and uses
neither. It never picks one silently.

Assumptions attach to SSA values, not to register names. `anal.gp` becomes the
contents of `entry(gp)`. If a MIPS PIC function recomputes `gp` from `t9` in its
prologue, later reads see the new definition. Its contents come from the
convention fact that `t9` holds the function's own address on entry. The
assumption stays on the entry value, and the two can be checked against each
other. Program-wide register facts are only a shorthand for "the entry value of
every function, and every definition the ABI says restores it".

Runtime values need rebasing before they mean anything statically. A pointer
recorded under ASLR is stored as module plus offset and mapped to the address in
the file r2dq is reading. A sample from a module it cannot map remains a plain
integer. Pointer authentication bits on arm64e are stripped by the architecture
adapter before rebasing, and the raw sample is kept for display.

Memory facts follow the same rules. Bytes from a section that is not writable
are proven. A region marked constant by the user is assumed. A memory dump from
a debugger is observed and belongs to one moment. It can name what a pointer
referred to, but it cannot replace a load, because another store may run first.

### 3. Construction

Use Braun's algorithm, run in stages like Ghidra's heritage:

1. **Registers.** Each register is read and written through its container
   register (`w0` as the low part of `x0`, `eax` of `rax`), with explicit piece
   and sub-piece operations. Containers and aliases come from the per-function
   `ArchModel`.
2. **Stack slots,** once stack-pointer analysis has fixed their offsets.
3. **Known globals** last.

Each stage adds SSA for one storage class without rebuilding the others.

### 4. Effects

- One memory token is threaded through stores, calls and loads, in CFG order.
- Each call gets explicit clobber definitions for caller-saved registers, taken
  from `tcck`/`afcrj`, like Ghidra's `INDIRECT` ops.
- Stack slots whose address escapes are invalidated at calls. Today they survive
  calls (`ReachingDefsPass.ts:690-713`).
- Stack slots that never escape are split off the memory token, so they behave
  like registers.

### 5. Passes on SSA

- Sparse conditional constant propagation with exact-width `bigint` arithmetic,
  replacing `ConstPropPass`.
- Copy propagation, global value numbering and dead-code removal.
- Flags turned into predicates, so conditions come from use-def links instead of
  the nearest compare by address.
- Rewrite rules written as declarative pattern files, replacing hand-written
  matchers.

### 6. Leaving SSA

This step is where output quality comes from.

- Merge values into variables using value-based interference (Boissinot et al.
  2009).
- Prefer merging values that share machine storage or an r2 `afvj` variable, as
  Ghidra's merge step does.
- Result: `x8 = …; x9 = &global; … = x8` becomes one named variable, and frame
  arithmetic and spills disappear because their values have no uses.

### 7. Views and checks

- There is one IR. Scripts see the same SSA values. Their non-SSA form is only a
  printed rendering after leaving SSA, not a second structure to keep in sync.
  The existing IR stays only until the migration removes it.
- Add a checker that runs in tests: definitions dominate their uses, every
  predecessor passes every block argument, and widths match.
- Add an SSA printer for debugging (`REFLOW_DEBUG=debug`).

## Design rules

The goal is fewer representations, not more.

- **One IR.** SSA replaces the per-instruction snapshots. It is not added next
  to them for good.
- **One type model.** r2dq has five type representations today: `TypeInfo` name
  strings, the barely used `TypeDescriptor`/`TypeKind`, `StructLayout`,
  `CTypeShape`, and per-language type strings. These should be merged into one,
  and this RFC adds none.
- **Value states are not types.** The lattice in [Value states](#2-value-states)
  says which values are possible (constant `5`, one of `{1, 2}`). A type says
  how to interpret the bits (`int32_t`, `char *`). They answer different
  questions and stay separate, as in every compiler.
- **Interfaces only replace existing duplication.** Add one only when at least
  two implementations already exist and dispatch is spread across files. The
  runtime if-chains in `IRBuilder`, `Structurer`, `Decompiler` and
  `CallSiteAnalyzer` meet that bar. Speculative extension points do not.
- **Block arguments, not phis plus block arguments.** Pick one notation.
- **Facts refine contents, never origin.** Hints, debugger state and traces
  share one fact record. Only an assumption may fold code. An observation
  annotates and proposes, and never removes a path.

## Risks and mitigations

| Problem                                                    | Mitigation                                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Partial registers (`w0`/`x0`, `al`/`eax`/`rax`)            | SSA over the container register plus piece/sub-piece operations (Ghidra)                                                        |
| Stack slots aren't known when SSA is built                 | Staged construction: add the stack once stack-pointer analysis is done                                                          |
| Calls with unknown effects                                 | Explicit clobber definitions from the calling convention, plus the memory token                                                 |
| Memory aliasing                                            | Memory token first; split out stack slots that never escape; value-set analysis later                                           |
| Too many copies when leaving SSA                           | Value-based interference and merging (Boissinot), preferring shared storage                                                     |
| Irreducible control flow                                   | Braun's algorithm handles it; structuring stays a separate step                                                                 |
| Very large functions (vim has one with 3,936 blocks)       | Pruned SSA and array storage, built once per function (today reaching definitions runs up to 4 times)                           |
| A stale or wrong hint folds a branch away                  | Only assumptions fold, each folded use records its source, and a proven value that disagrees cancels the fold with a diagnostic |
| Runtime samples from another build or another load address | Record the module and its base with each sample; drop samples whose module does not match the open file                         |

## Migration

Each step keeps `make test` green.

1. **SSA as an analysis.** Build SSA next to the existing IR. Answer the
   existing snapshot query ("what defines this register or slot here?") from
   SSA, behind the same interface as `ReachingDefsPass`.
2. **Use-def lookups.** Move `CallArgRecovery` and `ConditionRecovery` from
   backward scans to use-def lookups.
3. **Variables.** Add the merging step before structuring. Measure gotos and
   raw-register lines on `/bin/ls` and the test binaries.
4. **Remove the old path.** Delete the `ReachingDefs` snapshots and AST-level
   liveness in `PrologueEpilogueFilter` once nothing reads them.

External facts do not wait for SSA. Today a register with no reaching definition
in the function holds its entry value, so `anal.gp` can already be limited to
those reads. The fact record and its reader land first, and SSA later moves the
facts onto `entry` values
([FACTS-1](redesign.md#p2--dataflow-and-representation)).

### Success criteria

- No raw register names in C output for functions whose CFG is reducible.
- Dead stores and frame arithmetic absent from the `/bin/ls` output.
- One dataflow build per function.
- No regression in roundtrip tests (C, C++, Swift, Go).

## References

- [Land ahoy: leaving the Sea of Nodes (V8)](https://v8.dev/blog/leaving-the-sea-of-nodes)
- Braun et al., Simple and Efficient Construction of SSA Form, CC 2013:
  [project page](https://compilers.cs.uni-saarland.de/projects/ssaconstr/),
  [PDF](https://bernsteinbear.com/assets/img/braun13cc.pdf),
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
