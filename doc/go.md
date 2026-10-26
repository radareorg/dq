# Go output and native Go binaries

Select `pdqe.lang=go` to render the shared AST as Go. Symbol recovery is an
explicit radare2 analysis step:

```text
aaa
a:gopclntab apply
pdqe.lang=go
pdql main.hello main.sum main.choose
pdqa main.nested
```

`a:gopclntab` shows the recovered names; `a:gopclntab apply` installs the names
and flags. Use `a:gopclntab name main.` to find program functions among the
runtime and standard library. Reflow reads `a:gopclntab json` to retain the
original names and source locations, including generic shape names that radare2
must sanitize for flags. It does not run analysis or rename functions on its
own. A function must have analyzed basic blocks before it can be decompiled.

Go detection uses loader language, runtime symbols, or a pclntab section. This
also handles stripped Mach-O files that the loader identifies as C. ABIInternal
integer argument registers are supported on ARM64 (R0–R15) and AMD64 (AX, BX,
CX, DI, SI, R8–R11). Register input recovery follows the CFG rather than
assuming the C ABI's argument list. Positive stack offsets can describe spills
of register inputs; these are retained as locals instead of becoming spurious
parameters. Explicit stored signatures remain authoritative.

Verified stack-split guards and `runtime.morestack` retry blocks are removed
before loop analysis. The recognizer requires the expected goroutine guard,
stack comparison, runtime target, and retry edge. Other loops and runtime calls
remain visible. Known print helper prototypes prevent stale arguments and
spurious return values. Complete `printlock`/`printunlock` transactions with
supported contents become a single Go builtin `print` call, preserving the
transaction. String recovery respects byte lengths, including embedded NULs,
instead of decoding adjacent Go literals as one C string.

The renderer supports functions, scalar types and conversions, pointers, arrays,
conditionals, switches, loops, labels, and gotos. A do/while loop becomes a Go
`for` with a first-iteration flag so `continue` still evaluates the latch test.
C-style switch fallthrough becomes an explicit Go `fallthrough`. Conditional
expressions use typed immediately invoked functions. Raw memory operations use
`unsafe.Pointer`; include `import "unsafe"` when compiling such fragments.
Function snippets do not include a package or imports.

Shared recovery improvements include instruction-level CFG edges omitted from
block metadata, literal `cmn` equality tests, unsigned branch interpretation,
conditional-move input lifetime checks, and late link-register save cleanup. A
bounded immutable value-table lookup can become a switch for any renderer;
mutable or unbounded memory is never frozen into case constants.

## Reproducible checks

```sh
make
make -C test go-runtime
make test
```

The optional `go-runtime` target needs Go and radare2. It compiles new binaries
under `test/.out/go-runtime`, leaving existing test binaries untouched. It tests
Darwin ARM64, Linux AMD64, and stripped Darwin ARM64. Eleven recovered functions
are compiled with the host Go compiler and their output compared with the
original source over signed input ranges and recursion depths. Fixtures cover
standalone hello world, arithmetic, dense and sparse switches, for loops,
conditional accumulation, recursion, argument forwarding, and two generic shape
instantiations. Separate AST fixtures compile and execute continue/latch
semantics, fallthrough, gotos, booleans, and pointer operations.

## Current limits

This is native-code recovery, not a reconstruction of all Go source constructs.
Generic shape bodies retain their compiled specialization names and explicit
dictionary ABI parameters; source type parameter names and constraints are not
invented. Floating-point ABI inputs, aggregate and multiple-result ABI layouts,
ABI0 stack signatures, interface dispatch, maps, channels, goroutines,
defer/recover, and garbage-collector write barriers still need further semantic
recovery. Their machine operations or runtime calls remain explicit. Runtime
metadata and assembly alone do not establish arbitrary user-defined types.
Unknown machine effects can also prevent a fragment from compiling without
additional declarations or helpers. Passing the fixture corpus does not imply
complete coverage of the Go runtime or every compiler version.
