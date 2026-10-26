# V850 firmware correctness checks

The firmware setup script selects `iar` before analyzing functions and keeps
that convention throughout the session. The checksum routine at `0x9ae7c` uses
r1 for seed/result, tp for the input pointer, and r6 for length. A fresh session
therefore uses the right convention. For an older saved analysis made with
`reg`, recreate the function before assessing the output:

```
e anal.cc=iar
s 0x9ae7c
af-
af
afc iar
afs uint32_t super_xoriso(uint32_t seed, const uint8_t *buffer, uint32_t length)
pdq
```

The loop must read a byte, increment the pointer, look up the CRC table, shift
the previous checksum logically by eight bits, XOR the values, and return r1.
Zero length returns the incoming seed. The gp-relative table expression and r18
mask remain register expressions unless their values are established by the
analysis context. A comment describing entry register values is not proof that
every caller supplies those values.

## Why pdc showed an IRQ here

`irq.Real_Time_Clock_Divider_Tick` is a flag at interrupt vector address `0x80`.
The setup script names vectors as well as actual peripheral addresses. With
`asm.emu` and `emu.str` enabled, pdc starts with an unspecified buffer register
at zero, reads the byte `0x80` from firmware address zero, and labels that
_value_ using the flag at `0x80`. The label then follows the value into the XOR.
This does not establish a memory access to that interrupt vector or a device.

Changing only the byte at address zero to `0x81` in an r2 I/O cache removes both
IRQ comments while leaving the checksum instructions unchanged. That experiment
must use `e io.cache=true`; it does not require modifying the firmware file. pdq
preserves explicit hardware-register facts as volatile accesses, including
masked addresses, but does not promote these speculative pdc comments to facts.

## Regressions

`make test` includes immutable V850, ARM64 and x86-64 loop samples. Their
recovered C is compiled and compared with independent references in 30,960
executions. The V850 CRC sample uses the original instruction sequence behind a
standard ABI wrapper and receives its table as an argument. It needs no firmware
image.

Seven division samples are synthesized in an in-memory r2 file. Their recovered
C is compiled and checked in 215,040 executions, with UBSan at `-O0`, `-O2`, and
`-O3`, including signed overflow, zero divisors, halfword divisors and aliased
quotient/remainder registers. The zero-divisor checks cover r2's tested ESIL
model of setting overflow while leaving output registers unchanged; they do not
assert hardware-defined numeric results for exceptional division.

Unit tests also check pending ESIL values across register and memory writes,
masked stack addresses, nested masks, flag-based comparisons, exact stored
prototypes, hardwired register metadata, and preserving control-flow transfers
past bookkeeping writes. `decai -d` is available inside r2 for comparison; its
output is useful evidence but is not an execution oracle.

## IRQ control and device ordering

V850 `di`/`ei` and STM8 `sim`/`rim` become explicit system effects in IR,
rendered as `__reflow_v850_irq_disable()` / `__reflow_v850_irq_enable()` and
their STM8 counterparts. These are CPU intrinsics with no ABI result. A consumer
compiling recovered C must supply their target implementation, including a
compiler memory barrier. They preserve general registers, invalidate status
facts, and prevent shared-memory substitution or statement motion across the IRQ
operation. Device references remain volatile.

`make -C test firmware-runtime` (also in `make test`) synthesizes independent
STM8 and V850 critical sections, decompiles them with an SVD device description,
and executes the recovered C under UBSan at `-O0`, `-O2`, and `-O3`. Its hooks
check the device state at disable and enable, so a removed or misplaced write
fails at runtime. Hardwired-zero address terms are removed before device lookup.

## STM8 multiplication

Both `mul x,a` and `mul y,a` multiply the low index byte by A into a 16-bit
unsigned result. A and the other index register survive; H and C clear, and
other condition and interrupt bits survive. The semantic adapter synchronizes
these facts with fallback branch flags even when radare2 supplies MUL ESIL. The
behavior follows
[ST PM0044, MUL](https://www.st.com/resource/en/programming_manual/pm0044-stm8-cpu-programming-manual-stmicroelectronics.pdf),
page 120.

Unit tests enumerate all 65,536 operand pairs for both index registers with
nonzero high bytes and all initial CC bytes. The firmware runtime target also
executes recovered C for low/high result bytes, unchanged A, and carry branches:
eight synthetic functions at three optimization levels, 1,572,864 executions.

## Firmware traps and interrupt returns

V850 `trap` and `syscall` retain their immediate vectors as
`__reflow_v850_trap(vector)` and `__reflow_v850_syscall(vector)`. STM8 `trap` is
`__reflow_stm8_trap()`. These intrinsic boundaries do not imply a Linux syscall
number, syscall arguments, or an ABI return register. The unknown handler can
observe and replace machine state, so register and memory propagation stops
there. Handler bodies and platform syscall ABIs still require separate evidence;
the intrinsic renderer does not emulate a board's exception handler in host C.
V850 `syscall` dispatch depends on SCBP/SCCFG, as described in the
[Renesas V850E2S architecture manual](https://www.renesas.com/en/document/lbr/v850e2s-users-manual-architecture),
page 170.

V850 `reti`, `eiret`, `feret` and STM8 `iret` have distinct terminal intrinsics.
A function ending only with interrupt returns is void unless its prototype says
otherwise. No ordinary C return or ABI result is synthesized for that transfer.
Target implementations must restore the saved CPU context and never return to
the C caller. Radare2 ESIL regressions exercise the saved contexts and STM8's
nine-byte, big-endian interrupt frame. Function graph export includes interrupt
handlers, and returning software traps retain their continuation in analysis.

Unit tests cover every V850 trap/syscall vector and reject incompatible CPUs or
decode failures. Seven additional synthetic runtime cases check vector
retention, trap ordering, void interrupt signatures and terminal transfers at
three compiler optimization levels, using host hooks in place of real CPU
context restoration.
