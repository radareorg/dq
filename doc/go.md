# Go output and native Go binaries

Select `pdqe.lang=go` to render the shared AST as Go. Symbol recovery is an
explicit radare2 analysis step:

```text
aaa
i:go apply
pdqe.lang=go
pdql main.hello main.sum main.choose
pdqa main.nested
```

`i:go` shows the recovered names; `i:go apply` installs the names
and flags. Use `i:go name main.` to find program functions among the
runtime and standard library. r2dq reads `i:go json` to retain the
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
stack comparison, runtime target, and retry edge, including ARM64 paired
argument spills. Known panic helpers terminate CFG paths before this analysis:
radare2 can otherwise give a bounds panic a false fallthrough into the retry
block. Panic helpers cannot become assigned values or return expressions.
`panicBounds` operands come from per-PC metadata, so its register snapshots do
not become spurious function parameters. Other loops and runtime calls remain
visible.

Known runtime prototypes prevent stale arguments and spurious return values. In
particular, `convT` and `convTnoptr` take a type pointer and a value pointer;
adjacent string/length registers are not extra boxing arguments. Complete
`printlock`/`printunlock` transactions with supported contents become a single
Go builtin `print` or `println` call, preserving the transaction and its
spacing. String recovery respects byte lengths, including embedded NULs, instead
of decoding adjacent Go literals as one C string. `IndexByteString` and
`cmpstring` become `strings.IndexByte` and `strings.Compare`. Dynamic
pointer/length pairs remain explicit `unsafe.String` views until source string
variables can be recovered.

Standalone `memclrNoHeapPointers` and `memmove` become `clear` and `copy` over
`unsafe.Slice` byte views. Copy recovery retains overlapping-copy behavior and
does not duplicate effectful length expressions. Unknown helpers and unresolved
string literals remain explicit. The renderer omits unused storage declarations
and redundant declaration comments, and only emits `_ = local` for locals with
no reads.

## Aggregate values, multiple results, and errors

For binaries with Go DWARF types, r2dq reads function parameters and results,
including results attached to concrete instances of abstract functions. The
reader supports DWARF 4 and 5, GNU compressed debug sections, and ELF compressed
sections. It reads debug sections by file offset because loader virtual maps can
overlap or omit debug sections. Decompression has size bounds and checksum
validation; missing or unsupported metadata leaves the machine representation
explicit.

ABIInternal recovery recursively assigns integer struct fields, strings, slices,
interfaces, and zero/one-element arrays to ARM64 or AMD64 registers. Only
complete layouts fitting the available register banks are used. Structs retain
their source type even when they fit in one register. A string becomes one
parameter, a slice retains its length and capacity, and multiple results become
a Go result list and a single tuple assignment at each call. Secondary results
are preserved before generic cleanup can discard them. A source error's
type-word test becomes `err != nil`; its data word is retained for returns and
forwarding. Reentering a call in a loop invalidates substitutions that would
otherwise replace older saved results with the call's new value.

`convT`/`convTnoptr` boxing can become a concrete struct literal using the type
descriptor and frame stores. Vector copies are split into word lanes so fields
and string lengths survive. Static error payloads are read only from immutable
storage, including Mach-O segments with the actual `SG_READ_ONLY` flag. The
interface's type descriptor must match the concrete payload. A nil interface and
an interface containing a typed nil pointer remain distinct. Unresolved
interface words remain explicit instead of becoming a successful `nil` return.

For example, `net/netip.parseIPv6` can recover a `(Addr, error)` signature and
returns such as:

```go
return Addr{}, parseAddrError{
    in: in,
    msg: "zone must be a non-empty string",
    at: "",
}
```

These source signatures are not exported as incomplete single-result C
prototypes through `afs`. This also avoids replacing aggregate ABI parameters
with a misleading scalar signature in radare2.

The renderer supports functions, scalar types and conversions, pointers, arrays,
conditionals, switches, loops, labels, and gotos. A do/while loop becomes a Go
`for` with a first-iteration flag so `continue` still evaluates the latch test.
C-style switch fallthrough becomes an explicit Go `fallthrough`. Conditional
expressions use typed immediately invoked functions. Raw memory operations use
`unsafe.Pointer`; include `import "unsafe"` when compiling such fragments.
String helpers also require `import "strings"`. Function snippets do not include
a package or imports.

Shared recovery improvements include instruction-level CFG edges omitted from
block metadata, literal `cmn` equality tests, unsigned branch interpretation,
conditional-move input lifetime checks, and late link-register save cleanup. A
bounded immutable value-table lookup can become a switch for any renderer;
mutable or unbounded memory is never frozen into case constants.

## Reproducible checks

```sh
make test-roundtrip ROUNDTRIP=go
make -C test go-runtime
# Use a fresh destination for generated fixtures and compiler caches:
GO_TEST_OUTPUT=/tmp/r2dq-go-check make -C test go-runtime
make test
```

The [roundtrip suite](../test/README.md#recompilation-roundtrips) compiles
the exact redirected output of `pdq main.main` or `pdql` with
`pdqe.lang=go` and `pdqe.recompile=true`. The renderer supplies the package
declaration and recognized imports. The tests build with and without Go
compiler optimizations and compare both output streams and the exit status.

The optional `go-runtime` target needs Go and radare2. It compiles new binaries
under `test/.out/go-runtime`, leaving existing test binaries untouched. It tests
Darwin ARM64, Linux AMD64, and stripped Darwin ARM64. Eleven recovered functions
are compiled with the host Go compiler and their output compared with the
original source over signed input ranges and recursion depths. Fixtures cover
standalone hello world, arithmetic, dense and sparse switches, for loops,
conditional accumulation, recursion, argument forwarding, and two generic shape
instantiations. Separate AST fixtures compile and execute continue/latch
semantics, fallthrough, gotos, booleans, and pointer operations. Runtime AST
fixtures also execute byte-bounded string searches/comparisons, overlapping
copies, clears, and exact println spacing. Additional compiled fixtures on
Darwin ARM64 and Linux AMD64 verify struct parameters/results, strings, slice
capacity, multiple results, concrete error payloads, nil checks, forwarding, and
typed-nil errors against the original Go program. These checks include a loop
that retains the preceding call's result.

## Channels and maps

For small ARM64 and amd64 wrappers with Go DWARF signatures, the decompiler
can recover channel direction, send, receive, close, length, capacity and a
single send or receive with a default case. In the
[TryRead sample](../test/bin/roundtrip/go/channels.go), a drained closed channel
returns `0, false, true`. An empty open channel returns `0, false, false`.
The second result reports whether a value was sent. The third reports
whether the receive case ran.

Supported map wrappers include one- and two-result lookups, delete, clear,
assignment and increment. For word-sized integer values, assignment must
reload the original value from its ABI home slot and write to the pointer
returned by mapassign. Increment must update that same location.
The map descriptor, key registers and runtime helper must agree. The tests
exercise 32-bit and 64-bit integer keys and string keys, including embedded
NUL bytes. These rewrites require a complete match for the wrapper.

On ARM64, a range over a string slice can increment a map entry per item
and optionally return a lookup with its presence bit. Recovery requires the
empty path, both string words, the 16-byte stride, the remaining length,
the saved map and any final key to agree across the loop.

## Current limits

This is native-code recovery, not a reconstruction of all Go source constructs.
Generic shape bodies retain their compiled specialization names and explicit
dictionary ABI parameters; source type parameter names and constraints are not
invented. Aggregate recovery currently needs source type/signature evidence;
stripped free functions do not acquire invented signatures. Floating-point
register banks, aggregates spilled to the stack, ABI0 stack signatures,
interface dispatch, map writes inside larger functions, multi-case select, goroutines, defer/recover, and
garbage-collector write barriers still need further semantic recovery. Their
machine operations or runtime calls remain explicit. Runtime metadata and
assembly alone do not establish arbitrary user-defined types. Unknown machine
effects can also prevent a fragment from compiling without additional
declarations or helpers. Passing the fixture corpus does not imply complete
coverage of the Go runtime or every compiler version.

The [Go roadmap](roadmap/go.md) tracks remaining language features and the
checks needed for whole-package recompilation.
