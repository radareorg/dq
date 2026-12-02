# Function attributes

r2dq requires current radare2 git. Function attributes come from the uppercase
`attrs` string in `afij` and `aflj`; `afiaj` provides the same string on its
own. `agfj` does not provide it. There is no legacy `inline` boolean adapter.

```r2
afiaj @ main
afij @ main
afia+ inline @ sym.helper
pdqe.inline=true
pdq @ main
```

Attributes travel through function metadata, IR, recovery facts and AST. Direct
calls retain address-bound summaries, and JSON/S-expression output includes both
the original attributes and any derived forwarding/effect facts. Scripting
visitors can inspect `ir.attributes`, `ast.attributes`, `ast.callingConvention`,
and `CallExpr.functionSummary`.

| Letter | Meaning     | Use                                                                                                                     |
| ------ | ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| N      | noreturn    | Cut normal call continuations, preserve exception entries, suppress invented results and implicit returns.              |
| I      | inline      | Enable requested call expansion with `pdqe.inline`; preserve argument evaluation, frame isolation and recursion limits. |
| P      | pure        | Request a separate effect proof before memory propagation or unused-call elimination.                                   |
| V      | variadic    | Preserve unnamed parameters and recover their ABI locations; Darwin ARM64 unnamed arguments use the stack.              |
| T      | thunk       | Resolve verified target-only forwarding, recover target prototypes and retain the original machine destination.         |
| L      | library     | Use known prototypes when the function has no authoritative signature, while retaining explicitly selected bodies.      |
| S      | static      | Preserve internal linkage in source output. This is independent of static class methods.                                |
| C      | constructor | Preserve process-startup identity; use a native lifecycle annotation for compatible free functions.                     |
| D      | destructor  | Preserve process-shutdown identity; use a native lifecycle annotation for compatible free functions.                    |
| K      | naked       | Report the absence of a detected compiler frame. Use ordinary ABI recovery when supported by the instructions.          |
| Q      | interrupt   | Preserve machine state, avoid ordinary result inference and retain firmware interrupt-return semantics.                 |
| E      | lineal      | Respect the contiguous allocated extent during CFG repair. Branches and loops still come from CFG edges.                |
| R      | recursive   | Retain direct-recursion information and exclude it from the bounded leaf-effect proof.                                  |
| M      | method      | Retain receiver-convention information; class ownership still needs independent evidence.                               |

P, V, E, R and M are computed by radare2. Attribute export never attempts to set
these letters. Radare2 also detects K on ordinary frameless functions. Missing
letters do not establish stronger properties such as termination, non-recursion
or an ordinary ABI.

## Thunks and parameters

A T marker selects candidates; it does not prove transparent forwarding. r2dq
checks a single block of at most eight instructions, accepts only target setup
and an unconditional external transfer, and rejects changes to argument,
receiver, frame, link and preserved registers. Loaded relocation slots must be
the slots feeding the transfer, rather than unrelated data references.

Forwarding chains are cached and limited to sixteen nodes. Cycles, incompatible
calling conventions and unresolved targets retain their machine transfer.
Verified wrappers can inherit parameter/return information and effective
nonreturning/variadic behavior. Linkage and lifecycle attributes remain attached
to their original function.

A variadic wrapper cannot forward its unknown register/stack tail with an
ordinary C or Swift call. Its own body therefore retains the terminal machine
transfer, while callers can use the resolved callee and recover their actual
arguments. Unknown prototypes likewise do not turn a jump into a guessed
zero-argument call.

## Swift

Named conventions use `afcrj`. Dynamic conventions use `afchj`, including
`roles.T` for receiver storage, `roles.E` for error storage and explicit result
slots. A verified class owner allows a method to render inside a Swift
`extension` with implicit `self`. A convention's self role or M marker alone
does not establish a source class.

Nonreturning functions render with `Never`; internal free functions use
`private`; supported inline functions use `@inline(__always)`. Standard-library
import manglings retain their operation names. Resolved SwiftUI State getter and
setter names continue to participate in property recovery.

Native naked/interrupt and process-lifecycle flags remain comments where Swift
has no faithful source equivalent. They do not become Swift initializers or
deinitializers.

## Pure call effects and performance

The P heuristic alone never authorizes deleting or moving a call. r2dq proves
only small native x86-64/ARM64 integer leaves with one block, no memory access,
no unknown effects, no potentially trapping division, and an ordinary return.
Recursive functions, interrupt handlers, library bodies, thunks, dynamic
conventions and variadic bodies are excluded from this optional proof.

Verified calls can preserve frame-slot values when their storage registers
survive the ABI call. Caller-saved registers are still clobbered. Removing an
unused proven call retains observable argument evaluations exactly once.

Metadata and successful/failed proofs are cached per invocation. Named
convention JSON is shared across callees using the same convention; Swift
receiver overlays and dynamic convention slots remain per-function. Purity and
thunk proofs share a read-only architecture model, separate from each function's
ABI overrides. Purity probing is limited to thirty-two functions of at most 128
bytes and thirty-two instructions per invocation. Hitting the limit retains
conservative output. No whole-program IR is built to obtain call summaries.
Attribute edits refresh the editable metadata caches before the next
decompilation.

## Rendering and export

C/C++ use supported declaration and lifecycle annotations. A compiler `pure`
annotation requires the independent effect proof. External C inline definitions
retain I in a comment to preserve standalone definition linkage; internal C
definitions can use `static inline`. Naked/interrupt flags do not apply compiler
ABI modifiers to reconstructed high-level bodies.

Python uses `NoReturn` and valid star parameters; Rust uses its never type and
inline annotation. Other source renderers retain unsupported attributes in
comments. Structured output preserves all flags, including allocation and
receiver-convention facts that have no declaration spelling.

Export preserves writable attributes and calling conventions when changing a
prototype, and emits a single variadic ellipsis. Source receivers, dynamic
conventions, custom frames, variadic thunks and multi-result signatures retain
their machine prototypes rather than receiving an incomplete C prototype.

## Validation

Run `make`, `make test`, or the focused
`make -C test attributes-runtime R2=/path/to/current/radare2`. The runtime test
uses synthetic memory images and temporary compiler outputs, without rebuilding
committed binaries. It executes recovered x86/ARM64 thunk C, checks attribute
mutation and pure-call behavior, executes C startup/shutdown annotations, and
compiles/runs Swift receiver and nonreturning declarations.
