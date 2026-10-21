# Callable ABI evidence

Callable recovery separates the source callee from the machine code pointer,
context object, and JavaScript receiver. A call through an arbitrary register
does not prove a closure. Hidden arguments may be removed only when a signature
and the observed argument movement identify their role.

## Objective-C blocks

Clang's [Apple Blocks ABI](https://clang.llvm.org/docs/Block-ABI-Apple.html)
specifies an object header, two 32-bit integers, an invocation pointer, and a
descriptor pointer. Consequently the invocation offset is `pointerBytes + 8`: 16
on a 64-bit target and 12 on a 32-bit target. The invocation receives the block
object first, followed by the source arguments. Descriptor signatures are
optional; their location also depends on the copy/dispose-helper flag. Neither a
matching offset alone nor an arbitrary function pointer is adequate evidence for
discarding the first argument.

The new `test/bin/callable-objc` fixture compiled with Apple Clang emits
`ldr x8, [x0, 16]; blr x8` for `transform(value)`. The block is in `x0` and the
user value in `x1`. A capturing fixture supplies an actual stack block, rather
than a hand-written lookalike structure.

## Vala delegates

The
[Vala delegate specification](https://gnome.pages.gitlab.gnome.org/vala/manual/delegates.html)
distinguishes targeted delegates from `has_target = false` function pointers.
The
[CCode attributes](https://gnome.pages.gitlab.gnome.org/vala/manual/attributes.html)
allow the target argument position to change; the default trailing position must
not be imposed on a binding that provides a different position.

Valac 0.56.19 generated these distinct prototypes in the new Vala fixture:

```c
typedef gint (*Transform)(gint value, gpointer user_data);
typedef gint (*PlainTransform)(gint value);
```

Its wrapper takes `transform, transform_target, value` and invokes
`transform(value, transform_target)`. A delegate adapter therefore needs both
the target association and its argument position. A variable-name suffix is
insufficient to establish either fact.

radare2 6.2.2 DWARF import represents both typedefs as `gint (*)()`, losing
their parameter distinction. The accompanying upstream parser repair preserves
the full C prototypes. Even with that repair, C callback plus userdata and a
targeted Vala delegate remain indistinguishable without source/binding
association metadata. The adapter retains all explicit C arguments and elides a
target only for explicit callable role facts. Tests cover missing metadata, raw
full-argument calls, and supplied association facts. VAPI ingestion is not
implied by the native ABI.

## Swift thick functions

The existing
[`applyClosure` fixture](../test/bin/swift-bridge/bridge-samples.swift) was
compiled with Apple Swift 6.4 for Darwin arm64. Its source signature is
`(Int, (Int) -> Int) -> Int`; `swift-demangle` confirms that signature for
`$s13BridgeSamples12applyClosureyS2i_S2iXEtF`. The committed binary receives the
user value in `x0`, closure code in `x1`, and closure context in `x2`. It copies
`x2` to `x20` before `blr x1`. radare2's Swift calling-convention metadata
(`k anal/cc/cc.swift.self`) identifies `x20` as the context/self register; the
adapter reads that role rather than introducing a register-name table. DWARF may
locate the source closure at either its code or context word, so recovery also
verifies the complete typed parameter layout.

The DWARF closure type is `$sS2iIgyd_D`, a 128-bit implementation-function
descriptor. Separate temporary Swift 6.4 `-g -emit-ir` probes, checked with
`swift-demangle`, establish this supported descriptor subset:

| Descriptor     | Source callable type |
| -------------- | -------------------- |
| `$sS2iIgyd_D`  | `(Int) -> Int`       |
| `$sS3iIgyyd_D` | `(Int, Int) -> Int`  |
| `$sS2bIgyd_D`  | `(Bool) -> Bool`     |
| `$sSiIgd_D`    | `() -> Int`          |
| `$sSdSiIgyd_D` | `(Double) -> Int`    |
| `$sSiIgy_D`    | `(Int) -> Void`      |
| `$sIg_D`       | `() -> Void`         |

Type decoding and ABI recovery are separate. The parser recognizes a bounded set
of scalar descriptors; invocation recovery currently accepts synchronous
integer/Bool arguments and integer/Bool/Void results in registers. Floating
banks, aggregate results, async/throwing ownership conventions, generics, stack
arguments, and captured-field layouts remain unlifted. In particular,
`$sS2is5Error_pIgydzo_D` is a throwing descriptor and is rejected.

Both closure words must retain the identity of the same source parameter. User
arguments are frozen at the callsite, including copies made before later
register overwrites. Partial pointer writes, unknown effects, intervening calls,
and unresolved control flow reject reconstruction. The integration contract
requires `transform(value)` with an `Int` result; the generated Swift function
was also compiled and executed with positive and negative integer arguments.
Disabling `pdqe.lift.callables` retains the indirect machine invocation.

## C++ callables

The [Itanium C++ ABI](https://itanium-cxx-abi.github.io/cxx-abi/abi.html)
identifies lambda closure types and their call operators in mangled names. It
does not establish a universal capture layout. A resolved `operator()` method
and a receiver matching its owner are evidence for callable-object syntax;
capture offsets must remain untouched unless separately established.

The new C++ fixture keeps three cases separate: an `AddCapture::operator()`
call, a captured lambda's call operator, and an ordinary function pointer.
Clang's arm64 wrapper passes the callable object in `x0` and the user value in
`x1` when calling the known method. The ordinary function pointer has no hidden
capture object and must keep its full source argument list.

## Hermes JavaScript

Hermes'
[bytecode definitions](https://github.com/facebook/hermes/blob/main/include/hermes/BCGen/HBC/BytecodeList.def)
separate the function, `this` value, and user argument slots. Reflow already
preserves these through `CallExpr.callee`, `receiver`, and `args`. Callable
recovery reuses those fields; it must not turn `f.call(receiver, value)` into
`f(value)` or turn an unbound call into a receiver-bound call. Disabling native
ABI recovery does not disable existing JavaScript receiver semantics.

## Fixture policy

Only new fixtures are compiled for this work. Existing committed binaries are
not rebuilt. Each fixture directory records its own source and build command;
portable synthetic tests cover pointer widths and conservative rejection where a
local compiler cannot produce every target layout.

## Current recovery boundaries

Native recovery requires known integer/pointer parameter and result types that
fit the architecture's argument registers. Floating-point banks, stack
arguments, struct returns, unknown arity, and guessed capture layouts remain
explicit. Integer arguments use their real register view (for example Vala
`gint` uses `w0`), while code/context pointer identities require full
pointer-width proof. Shared register provenance freezes entry values through
copies and rejects unknown effects, calls, partial writes, ambiguous control
flow, and loop-carried entry claims. The block-specific proof additionally
checks the typed invoke load and the original block object supplied in its first
argument.

Actual new native compiler fixtures and provenance are in `test/bin/callable-*`.
Portable tests cover ARM32, ARM64, x86-64, explicit Vala role facts, C++ owner
mismatches, source aliases, replaced context, unsupported metadata, and existing
Hermes receiver semantics with native lifting enabled or disabled.
