# Delayed control flow

Delay slots belong in native control-flow normalization, before data flow and
structuring. Renderers should consume ordinary ordered IR without knowing which
CPU deferred a transfer.

## Plan

- [x] Reproduce the supplied MIPS sample and separate decoder failures from
      lifting failures.
- [x] Recover proved unsigned sign-bit comparisons (`1474131`).
- [x] Preserve unmodeled effects as state barriers, never invented ABI results
      (`b4feb71`; isolated build/typecheck and all 93 unit files pass).
- [x] Simplify exact constants and repeated equal-width sign extensions without
      removing word-operation boundaries (`dc6242c`; isolated build/typecheck
      and all 94 unit files pass).
- [x] Keep context-dependent ESIL VM control opaque while preserving validated
      Dalvik throw recovery (`24158ad`; isolated build/typecheck, 95 unit files
      and the five affected managed integration contracts pass).
- [x] Introduce one shared normalization stage with architecture adapters
      (`303f607`).
- [x] Use MIPS and SPARC examples to test predicate/target capture, calls,
      returns, annulment, invalid slots and independent entries into slots.
- [x] Run independent review, builds, type checks and full regression suites;
      commit each validated milestone.

## Contract

An adapter supplies evidence for the transfer, its ordered effects before the
slots, the sampled target and predicate, the physical slots, and which paths
execute each slot. Slot execution can be unconditional, taken-only,
fallthrough-only or suppressed. A delay count alone does not establish that
policy. The adapter must preserve the architecture's link-register convention
and instruction widths; the shared stage must not guess them from register
names.

The shared stage validates the instruction sequence and CFG entries, captures
values that must survive slot effects, executes each slot on its proved paths,
then performs the transfer. Call arguments are read after their slot setup;
branch predicates and indirect targets are sampled before slot modifications.
Return slots retain their visible effects. Synthetic captures need declared
storage, normal def/use tracking and identities that cannot be mistaken for the
original call site.

Captured indirect callees use the shared expression-callee representation even
when `pdqe.lift.callables=false`: retaining the sampled target is required for
correctness, independently of source-level callable recovery. Compatible known
function-pointer types should survive capture. Per-call ABI argument candidates
are distinct from current-function input registers and do not establish arity.

The normalizer must preserve machine-address provenance while downstream passes
consume execution order. Branches into slots, missing slots, conflicting
targets, unmodeled slot effects and unsupported nested transfers require an
explicit fallback unless separate CFG paths can be proved. Unsupported effects
must not become expression values, disappear during cleanup, or allow register
values to be propagated through them.

## Architecture evidence

MIPS currently emits an ESIL VM protocol using `$ds`, `SETJT` and `SETD`, with a
trap for a transfer executed inside a delay slot. These tokens are not ordinary
register names. An adapter can remove that exact guard only after proving its
instruction is outside a slot; unrelated traps remain visible.

The capstone SPARC backend currently supplies native transfer metadata without
ESIL. In particular, annulled conditional branches still report `delay=1`. SPARC
decoding therefore needs a separate adapter, with explicit proof for any native
instruction semantics it reconstructs. Register-window operations must not be
treated as ordinary moves. The GNU SPARC backend's different metadata requires
its own validation rather than inheriting capstone assumptions.

Existing real binaries used for investigation, without modifying them:

- `../radare2/test/bins/elf/elf-Linux-SparcV8-bash`
- `../radare2/test/bins/elf/elf-solaris-sparc-ls`
- `../radare2/test/bins/elf/sparc-1`

Solaris `ls` has a useful leaf example at `sym.set_quoting_style` (`0x22a74`):
its conditional branch has a `sethi` slot, and its `retl` has a store slot. New
self-contained fixtures should include source and build instructions; existing
committed binaries must not be rebuilt.

The supplied `/Users/pancake/Downloads/SLUS_291.11` is ELF32 with 64-bit MIPS
register metadata. After radare2's `0402c7c475` fix, fresh analysis stops at the
invalid instruction at `0x100474`, so `0x100488` is no longer inside the old
`fcn.00100460`. Explicit analysis from `0x100488` exposes the body but omits its
prologue and stops at another invalid instruction. That partial function cannot
prove the original arguments or complete return path. Old CFG snapshots are
useful lifting regressions, not evidence that the decoder recognizes PS2 code.

MIPS word operations still require truncation/sign extension even when the GPR
is wider. Redundant cast cleanup must preserve these boundaries; pointer width,
register width and stack argument slot size are distinct ABI facts.

## Upstream fixes

The investigation produced three fixes in `../radare2`:

- `db22f254a9` corrects SPARC operand metadata, computed transfers, call delay
  metadata and the outgoing return-register role.
- `89ab06a793` exposes the existing GNU MIPS r5900 decoder through CPU
  selection.
- `ad4a054e1a` stops function analysis at known non-executable sections even
  when an executable segment maps them. Explicit non-code analysis and raw
  inputs retain their existing behavior.

The MIPS/SPARC analysis suites passed 86 tests with eight existing
Capstone-version skips; the complete x86-64 analysis suite passed 158 tests. The
section-boundary bug was exposed by the syscall integration fixture: analysis
was decoding its `"Hello, world!"` data after the final syscall.

For the supplied PS2 binary, select the GNU decoder before analyzing:

```text
e asm.arch=mips.gnu
e asm.cpu=r5900
s 0x100460
af
pdq
```

Recognizing an instruction does not establish its semantics. GNU r5900 still
lacks ESIL for quadword saves/restores and some shifts; these require visible
unmodeled-instruction barriers. The bounded SPARC adapter likewise leaves
register-window operations and unsupported instruction forms opaque.

## Sample results and remaining work

The supplied MIPS sample has no ESIL parse errors or residual VM-control tokens
with the shared normalizer. The preserved original CFG retains two explicit
invalid-decode barriers; fresh partial analysis from `0x100488` retains one. The
four-argument call and branch-label positions have regression coverage. Neither
partial analysis nor an old CFG proves the complete original function.

With GNU r5900 selected, the same function instead exposes ten decoded but
unmodeled instructions: four `sq`, four `lq`, `dsll32` and `dsrl32`. All ten now
have standalone diagnostics rather than silently disappearing. Full recovery
requires implementing those machine effects, including 128-bit quadword storage.
Removing their barriers without semantics would reintroduce data loss.

The Solaris `sym.set_quoting_style` leaf lifts its branch and return slots
without opaque diagnostics. SPARC register windows, V9 predicted branches and
other unsupported forms remain separate work; the initial adapter proves only
its supported V8 integer subset.

## Validation

For `303f607`, the macOS build, Deno typecheck and all 101 unit files pass. The
full integration suite passes 120 cases with zero unexpected failures, two
existing expected failures and one `/bin/ls` version skip. All five new SPARC
fixtures and all five Hermes fixtures execute their checks. The Vala runtime
target also compiles and executes its generated wrappers successfully.

The Linux build and all 101 unit files pass. Its full integration suite passes
103 cases with zero unexpected failures, three existing expected failures and 17
platform skips; all five new SPARC fixtures and all five Hermes fixtures execute
their checks.

The Linux matrix uses x86-64 Deno and GCC with a native ARM64 radare2 backend
inside the local containers. Its backend is the previously validated git
snapshot `805fc5e0d2` plus the exact `ad4a054e1a` section-boundary patch,
rebuilt and installed before testing. This validates the x86-64 test selection
locally; it does not substitute for a hosted x86-64 runner.

Hosted CI cannot currently start its jobs:
[run 39618553988](https://github.com/radareorg/ralift/actions/runs/39618553988)
reports failed account payments or an exceeded spending limit, with no job steps
executed. The local checks do not establish a hosted CI result for the new
commits.

References: [radare2 ESIL](https://book.rada.re/emulation/esil.html),
[Oracle SPARC architecture, section 6.3.4](https://www.oracle.com/jp/a/tech/docs/technical-resources/160112-ua2015-d1.0.0-p-ext.pdf),
and the local radare2 MIPS/SPARC backend sources and regression corpus.
