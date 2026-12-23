# Recover readable rotate operations

The TypeScript source is [recover-rotate.ts](recover-rotate.ts). The Makefile
compiles it with `r2frida-compile -B iife -S -T full` before running it:

```sh
make -C examples/scripts recover-rotate
```

The harness compiles `test/bin/scripts/rotate.c` into its temporary build
directory using the host compiler; committed binaries are never overwritten. It
then runs this script on `rotate64`. Typical ARM64 output is:

```c
uint64_t rotate64(uint64_t value) {
    return rotr64(value, 51);
}
```

An x86 compiler may produce the equivalent `rotl64(value, 13)`. Both forms pass
the integration contract. To use it on an existing binary:

```text
s sym.rotate64
pdq. examples/scripts/recover-rotate.js
```

This is a custom AST pass using post-order `rewriteExpressions`. It replaces
native rotate nodes, or complementary constant left/right shifts of the same
plain variable, with a readable pseudo-intrinsic. It requires a known 32- or
64-bit operand width. For typed rotates recovered by the core it also accepts
a variable count. The helper must reduce that count modulo the width and
return the input at zero. Constant counts must be strictly between zero
and the width.
The shift-pair form requires matching widths and counts whose sum is the width.
It excludes volatile variables, arithmetic right shifts and repeated effectful
operands such as calls or memory reads.

The replacement retains the original address, annotation and result type. The
example emits `rotl32`, `rotr32`, `rotl64` or `rotr64` as pseudocode helpers;
provide implementations if compiling the output. The script does not claim to
recover an original source function with that name. Unproved patterns stay
unchanged. Semantics and signatures should be changed in the earlier `ast` hook;
this final pass preserves the already recovered rotate's bit operation.
