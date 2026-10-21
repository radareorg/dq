# Delayed control flow

Delay slots belong in native control-flow normalization, before data flow and
structuring. Renderers should consume ordinary ordered IR without knowing which
CPU deferred a transfer.

## Plan

- [x] Reproduce the supplied MIPS sample and separate decoder failures from
      lifting failures.
- [x] Recover proved unsigned sign-bit comparisons (`1474131`).
- [ ] Preserve unmodeled effects as state barriers, never invented ABI results.
- [ ] Introduce one shared normalization stage with architecture adapters.
- [ ] Use MIPS and SPARC examples to test predicate/target capture, calls,
      returns, annulment, invalid slots and independent entries into slots.
- [ ] Run independent review, builds, type checks and full regression suites;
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

References: [radare2 ESIL](https://book.rada.re/emulation/esil.html),
[Oracle SPARC architecture, section 6.3.4](https://www.oracle.com/jp/a/tech/docs/technical-resources/160112-ua2015-d1.0.0-p-ext.pdf),
and the local radare2 MIPS/SPARC backend sources and regression corpus.
