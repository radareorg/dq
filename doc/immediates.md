# Integer immediates and radare2 hints

`mov edi, 0xffffffff` on x86-64 writes the 32-bit bit pattern and zeroes the
upper half of `rdi`. It does not sign-extend to a 64-bit `-1`. The prototype
`void exit(int status)` makes the low 32 bits a signed integer at the call
boundary, so the recovered argument is `exit(-1)`. An unsigned 32-bit parameter
retains `4294967295`; a signed 64-bit parameter also retains that positive
value. Register writes alone do not justify interpreting every all-ones
immediate as negative.

Reflow converts exact integer literals at known parameter and explicit cast
boundaries. It keeps pointers, floating-point values, unknown parameters and
variadic arguments out of those conversions. Large values stay in BigInt form
when Number would lose precision.

User presentation hints are separate from machine values. Current radare2 git
exposes `immbase` and `nword` in `aoj`, `pdj` and therefore `agfj`. Reflow
carries supported numeric hints through IR and AST constants into the C and
Python renderers:

| Command at the immediate-producing instruction | Output argument                |
| ---------------------------------------------- | ------------------------------ |
| no hint                                        | `-1` (from `exit`'s prototype) |
| `ahi 10`                                       | `-1`                           |
| `ahi 10u` (JSON base 11)                       | `4294967295`                   |
| `ahi 16`                                       | `0xffffffff`                   |

Binary and octal bases are also supported. Hints control spelling without
rewriting ESIL or the underlying constant value. `nword` selects the numeric
operand; a memory displacement must not accidentally select the immediate.
Unsupported symbolic/string hint bases keep the ordinary rendering.

The committed `test/bin/exit-negative` samples were built once with Zig 0.17's
`zig cc`, using x86-linux-gnu, x86_64-linux-gnu, aarch64-linux-gnu and
big-endian mips-linux-musleabi. Their Makefile records the build commands. The
MIPS compiler puts `a0 = -1` in the `jal exit` delay slot. Radare2 must keep
that slot when chopping a non-returning call; Reflow must fold reads of the
hardwired `zero` register before propagating the argument.

The JSON hint and non-return delay-slot fixes are in radare2 commits
`cfa6ef67aa` and `cfb983bfa5`. Released versions predating these commits cannot
pass all of the hint and MIPS regression contracts. CI builds radare2 from git
rather than relying on a release package.
