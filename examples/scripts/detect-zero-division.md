# Detect zero divisors

The TypeScript source is [detect-zero-division.ts](detect-zero-division.ts).
Build the plugin with `make`, then run the example from the repository root:

```sh
make -C examples/scripts detect-zero-division
```

The Makefile compiles the script using `r2frida-compile -B iife -S -T full` and
decompiles a native fixture containing an explicit zero-divisor instruction. The
fixture is analyzed, never executed. Typical ARM64 output is:

```json
{
  "function": "dbg.divide_by_zero",
  "findings": [
    { "address": "0x100000384", "operation": "division" }
  ]
}
```

Addresses depend on the binary. x86 `idiv` computes both quotient and remainder,
so it can produce two findings at the same instruction address.

To inspect an existing binary, select a function in radare2:

```text
s main
pdq. examples/scripts/detect-zero-division.js
```

The `ir` hook captures unsigned/signed division and remainder expressions before
AST recovery can simplify them. The `ast` hook checks those original divisors
using the engine's existing incoming register snapshots. It recognizes numeric
zero constants, hardwired zero registers, sign extensions of zero, and registers
whose incoming value is known to be zero. It reuses analysis without adding a
second data-flow pass or changing the function. Duplicate findings of the same
operation at one address are suppressed; opaque instructions are skipped.

These are zero-divisor patterns in lifted instructions, including operations
inside guarded expressions. A finding does not establish reachability or a
runtime exception: ARM64 integer division by zero returns zero, while x86
integer division faults. Unknown divisors and memory loads are not reported; the
script does not perform symbolic execution or prove a function safe. With
`pdqe.analysis.reachingdefs=false`, only literal and hardwired-register zeros
are recognized.

The JSON renderer replaces source output for this invocation and leaves radare2
metadata unchanged.
