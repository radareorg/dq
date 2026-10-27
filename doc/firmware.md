# Firmware and device registers

Load the image using the target project's radare2 loader first. Its
architecture, flash base, RAM, EEPROM and peripheral maps are inputs to
decompilation. Reflow uses the existing functions and maps; it does not infer
the board memory layout. For example, a raw STM8 image might be loaded with:

```sh
r2 -a stm8 -b 16 -n -m 0x8000 -i board.r2 -i /path/to/reflow.r2.js flash.bin
```

Use the current radare2 register profile: STM8 has a 24-bit PC, a 16-bit SP,
16-bit index registers, and independent 8-bit A and CC registers. Reflow's STM8
fallback models big-endian memory words explicitly, including PUSHW/POPW's
next-free stack convention. Instruction details follow ST's
[STM8 CPU programming manual](https://www.st.com/resource/en/programming_manual/pm0044-stm8-cpu-programming-manual-stmicroelectronics.pdf).

## CMSIS-SVD input

Supply an SVD file to resolve device addresses and bit masks:

```text
pdqe.hardware.svd=/path/to/device.svd
pdqe.export=false
pdq @ function_address
```

The path is read through the host file API. An empty setting disables SVD input.
Facts refresh on the next decompiler invocation. The SVD file is an external
input; importing it does not modify the radare2 session or copy it into the
repo.

The C renderer emits definitions for the registers and masks used by a function:

```c
#define TIMER_CTRL (*(volatile uint8_t *)0x5102)
#define TIMER_CTRL_ENABLE_Msk 0x1u

/* A bit set and a bit clear, preserving all other bits. */
TIMER_CTRL = (TIMER_CTRL | TIMER_CTRL_ENABLE_Msk);
TIMER_CTRL = (TIMER_CTRL & ~TIMER_CTRL_ENABLE_Msk);
```

These are masks, rather than compiler-dependent C bitfield layouts. Names,
addresses, access widths, access permissions and field layouts come from the
SVD. Reset values are not treated as the runtime contents of a device register.
Direct device loads remain observable even when their results are unused, and
are not substituted into repeated uses. Ordinary RAM references continue to use
radare2 flag names where the address is within the named object's size.

The reader accepts concrete 8-, 16- and 32-bit registers, inherited register
sizes and permissions, and `bitOffset`/`bitWidth`, `lsb`/`msb` or `bitRange`
fields. Derived objects, arrays, namespaces and clustered peripherals require an
expanded SVD. Ambiguous address aliases and accesses with a different width
retain their raw representation. Device naming currently targets the C renderer;
other renderers retain ordinary memory expressions.

## STM8 coverage

When the decoder provides no ESIL, Reflow lifts direct loads and stores, logical
operations, addition/subtraction with carry/borrow, increment/decrement, clears,
compares, zero/sign tests, shifts and rotates through carry, bit
set/reset/complement and bit-test branches, conditional jumps, stack
saves/restores and carry controls. Memory and register transfers have distinct
flag behavior. Comparisons retain unsigned borrow and signed overflow, and
bit-test branches also update carry.

Pointer-indirect encodings whose text resembles a direct access are kept opaque.
Other unsupported instructions produce an addressed `__reflow_unknown_effect`
and invalidate inferred state. Pointer indirection, multiply/divide, word and
accumulator rotations, interrupt context restoration, half-carry conditions and
calling convention inference still need more coverage; return types without
prototypes remain inferred. Keep checking the disassembly when reviewing a
function.

## ARM32 and Thumb ELF images

Keep the ELF loader enabled. It supplies section mappings, relocations and
ARM/Thumb mapping symbols. For the Samsung Powerbot images, no board-specific
raw-image mapping script is needed:

```sh
r2 -NN -e bin.relocs.apply=true -e bin.demangle.trylib=true \
  -i /path/to/reflow.r2.js /path/to/firmware/usr/bin/max
```

For a selected symbol, create its function and request C++ output:

```text
af @ 0x1d2fb8
pdqe.export=false
pdqe.lang=cpp
pdf @ 0x1d2fb8
pdq @ 0x1d2fb8
```

The sensor APIs are in `usr/lib/libcapi-rvc-sensor.so.0.0.1` and
`usr/lib/libmmfrvcsensor.so.0.0.0`. Run `aaa` after loading either library. In
particular, identifying the shared error-conversion helper before decompiling
its callers prevents a backwards tail call from being absorbed into a caller.

The ARM32 lifter preserves full-width masked effective addresses, folds constant
PC alignment, reads literal pools using the binary's byte order, and lifts
register-list loads with register-sized strides. Thumb instruction width does
not determine argument or stack-variable width. Unsupported address expressions
and invalid register lists remain explicit unknown effects instead of turning
into a zero address. Predicated instructions retain their flag dependencies;
compare and basic add/subtract flags include unsigned borrow and signed
overflow. Flag inputs are captured before an in-place data write.

Decompilation reads the existing session. It never runs `aaa`, `aft` or `avrr`.
An address without an analyzed function reports that `af` or `aaa` is required;
it does not create a function as a fallback.

Scalar VFP loads, stores, arithmetic, comparisons and FPSCR transfers require
radare2 commit `5ae94b121a` or later. Reflow recovers floating-point values and
ARM predicates from those effects, including unordered comparisons with NaNs.
When FPSCR is read explicitly, its representation remains available instead of
being replaced by a floating-point condition. The reviewed `CInsA::GetGyW`
method now retains both angle adjustments, its scale load and its float return.

C++ references use lvalues for accesses matching the referent's width. Partial
accesses keep an explicit address and width. Unknown class sizes do not imply
one-byte array elements: raw object accesses retain byte offsets and decoded
widths until field metadata is available. Imported mangled symbols retain their
C++ parameter lists, and direct call addresses distinguish overloads. A scoped
name alone does not establish an implicit receiver for call-arity recovery.
Entry-value names also stop at the entry value: later reuse of an ABI register
does not rename a call result to `this` or overwrite a source parameter's name.

For C and C++, ordinary constant stores can become an exact-span `memset` plus
overrides. The pass preserves unwritten gaps and stops at observable reads,
unknown writes and calls. Repeated statement groups with a proven constant
memory stride can become counted loops, retaining the original call and access
order. Device and volatile accesses are excluded. The `CInsA` constructor and
destructor exercise these transformations; unknown layouts use typed array views
rather than invented member names. C++ uses `reinterpret_cast` for these views;
C uses C casts. Full 32-bit bitwise masks print as `UT32_MAX`, while all-ones
constants in a known signed integer context print as `-1`.

The reviewed Powerbot functions include the byte/word `data2buf` overloads,
`mx_packet::get_len`, its constructor and `compose`, plus sensor `prepare`,
`take_picture` and `get_capture_resolution`. Small converters now retain their
buffer writes and reference updates. Larger methods still expose limitations:
redundant width masks, register temporaries, return-type inference, incomplete
object layouts, some unresolved indirect calls and incomplete argument recovery
for untyped C APIs and variadic logging calls. Decompiled output still needs
comparison with the disassembly; it is not uniformly recompilable C++.

### Function return information

Current radare2 `afsj` distinguishes these cases:

| JSON field         | Meaning                                                 |
| ------------------ | ------------------------------------------------------- |
| `"ret": null`      | The return type is unknown; inference remains possible. |
| `"ret": "void"`    | An explicitly declared void return.                     |
| `"ret": "int"`     | A known return type, here `int`.                        |
| `"noreturn": true` | The function does not return to its caller.             |

There is no separate `ret_unknown` flag. The nullable `ret` change is in radare2
commit `c8154d2759`; older builds that use `void` as an unknown default cannot
provide this distinction. Thumb argument and default stack-local widths are
corrected in `eeee89d14e` and `95d72507ee`, respectively.

## V850 return epilogues

`dispose imm5, list12, lp` is an ordinary return when its register list restores
`lp`. Reflow checks the encoding and handles that restoration before considering
the link value left by earlier calls. A replacement link loaded from a non-stack
address remains an explicit indirect transfer. The regression includes the
reported `prepare {r29, lp}` / `dispose 0, {r29, lp}, lp` function and executes
a call followed by a restored return with UBSan. The instruction order follows
the DISPOSE description in the
[Renesas V850E2S architecture manual](https://www.renesas.com/en/document/lbr/v850e2s-users-manual-architecture).

## Xtensa ELF images

Load the ELF normally and analyze its functions before requesting `pdq`. Reflow
uses the register profile to identify `a1` as the stack pointer and decodes each
CALL0/4/8/12 or CALLX variant to recover its outgoing register window. Escaped
stack slots reserve their known frame interval; mixed-width accesses retain
their decoded load/store widths. Use `pdqe.casts=true` when checking generated C
with a compiler.

Hardware `loop`, `loopnez` and `loopgtz` instructions are checked against their
instruction bytes. Reflow splits the CFG at the decoded loop boundaries and adds
the implicit sequential backedge before value propagation. A separate unsigned
32-bit counter captures the source register once. The body retains its final
instruction, early exits and branches to the latch. `loopnez` skips zero,
`loopgtz` skips signed nonpositive counts, and unguarded `loop` with zero
represents 2^32 iterations. These rules follow the Loop Option and instruction
descriptions in the Cadence
[Xtensa ISA summary](https://www.cadence.com/content/dam/cadence-www/global/en_US/documents/tools/silicon-solutions/compute-ip/isa-summary.pdf).

Recovery assumes normal execution with hardware loops enabled. Calls inside the
loop, overlapping loop banks, manual loop/status-register accesses, undecoded
branch targets, and entries that bypass setup and can reach the latch produce an
explicit unknown effect with a reason. Shared return paths inside the loop's
address range can be entered from outside when they cannot reach the latch
without running setup again. Unreachable alignment bytes after a terminal
transfer are allowed.

Shared blocks before the nominal entry are emitted after the main body, with
physical fallthrough made explicit when layout changes. Dominance and entry
values start at the actual function entry. Shared setup effects and jump targets
survive tail inlining, including targets nested outside a parent's original
address span. Compare output with disassembly; the complete firmware is not
uniformly recompilable.

Radare2 commits `0c6446e54b` and `34dfdc1adc` provide loop setup ESIL, loop
register transfers and accurate skip conditions. They do not emulate the fetch
engine's implicit loopback. Reflow supplies that edge in its own IR. Commits
`375c852bed` and `7190b09119` normalize bit-test branch destinations to absolute
ESIL targets and test all four forms. Reflow also preserves the predicate when
an older ESIL expression computes a relative PC destination.

```sh
deno run --allow-read --allow-write --allow-run --allow-env test/scripts/check-xtensa-loops.ts
deno run --allow-read --allow-write --allow-run --allow-env test/scripts/check-xtensa-stack.ts /tmp/xtensa-demoxref.elf
```

The loop check executes fourteen recovered functions at `-O0` and `-O2` with
UBSan. It covers count capture, sequential loops, signed guards, zero-count
entry, early exits, shared returns, blocks below entry, explicit fallthrough,
and branches to the final instruction. The stack check executes three recovered
functions with ASan/UBSan and optionally syntax-checks `entry0` and
`fcn.4008b2f0` from the supplied ELF without rewriting their C.

## Synthetic regressions

```sh
make
make test
deno run --allow-read --allow-write --allow-run test/scripts/check-stm8.ts
deno run --allow-read --allow-run test/scripts/check-arm32.ts
deno run --allow-read --allow-write --allow-run test/scripts/check-arm-vfp.ts
```

The STM8 command creates temporary independent instruction blobs and an SVD,
runs the actual radare2/plugin pipeline, checks volatile reads, field masks and
saved index registers, and removes its inputs afterwards. No firmware image is
used in these tests.

The ARM32 command uses independently assembled ARM and Thumb instructions in
memory-backed r2 sessions. It checks output-buffer stores, C++ reference
updates, register-list epilogues, predicated returns and Thumb literal pools.
The unit tests also cover malformed addresses/lists, both endian byte orders,
arithmetic flag boundary cases, opaque class offsets and C++ overload arity. It
also verifies that `pdq` leaves a fresh session unanalyzed and succeeds after an
explicit `af`. The VFP command compiles the actual generated C++ and executes 14
floating-point cases, including NaNs, infinities and signed zero. Unit tests
compare all 14 ARM conditions across ordered and unordered floating-point
inputs, and check initialization bytes and repeated calls before and after
optimization.
