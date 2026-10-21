# Vala output

Select `pdqe.lang=vala` before `pdq`. Vala uses the shared analysis and
control-flow pipeline, followed by a typed semantic pass and a C-family renderer
with Vala types, nullable strings and boolean expressions.

```text
pdqe.lang=vala
pdqe.vala.gir=path/to/MyLibrary-1.0.gir
pdqe.vala.vapi=path/to/my-library.vapi
pdq
```

`vala.gir` and `vala.vapi` are optional explicit inputs, required together for
instance recovery. GIR supplies native ABI facts; VAPI proves the actual Vala
namespace, class, instance/static role, method spelling and source signature.
GIR alone never proves a Vala source call. Both files are read through radare2's
IO API, without a shell. Paths currently accept letters, numbers, underscore,
dash, slash and dot, and must end in `.gir` or `.vapi`, respectively.
Unsupported or malformed metadata leaves native calls explicit. The XML reader
rejects DTDs/entities, ambiguous symbols and contradictory scalar declarations;
input is bounded to 16 MB, 250,000 elements and 64 levels.

## String comparisons

An exact, direct two-argument `g_strcmp0(a, b)` compared with zero becomes Vala
`a == b` or `a != b`. Both operands retain their evaluation order and occur
once. Nullable Vala string comparison has the same null equality behavior: two
nulls compare equal; null and non-null compare unequal. Character-pointer
parameters used exclusively in these source string operations may become
`string?`. Pointers with other uses retain their native type and an explicit
use-site cast.

Ordering comparisons and bare integer results keep their comparison-function
meaning, rendered with `GLib.strcmp`; this Vala binding names `g_strcmp0`.
Indirect calls, unexpected arity and comparisons with nonzero constants remain
explicit. The pass does not infer strings from arbitrary pointer comparisons.

## Instance calls

Method recovery requires a matching VAPI method declaration and an exact GIR
`c:identifier`, a class with a known native `c:type`, an explicit leading
`instance-parameter`, a matching typed receiver, and compatible user arguments.
A custom C symbol can therefore become `counter.add(value)` without relying on a
prefix. A static function with the same first pointer argument remains a
static/native call. Missing metadata, wrong owners, ambiguous names, unknown
arguments and integer range overflows retain all native arguments.

The source namespace and method spelling come from VAPI, including exact
`CCode(cname=...)` overrides. For example GObject/Gio VAPIs expose classes in
`GLib`; `g_object_notify` binds to `notify_property`, not GIR's `notify`
spelling. Static, property-only, generic, async, unsupported annotation/ABI, or
mismatched source declarations remain explicit. The bounded VAPI reader handles
ordinary namespace/class declarations, explicit C names and namespace/class
prefixes; conditional declarations are skipped conservatively. It does not infer
property syntax or assume that the installed GIR and VAPI versions are
interchangeable.

This first implementation accepts scalar method results and borrowed input
arguments. String arguments use GIR's UTF-8/nullability facts; canonical numeric
boolean arguments become `true`/`false`. Borrowed native object-pointer locals
are `unowned`. Unproven object-pointer returns remain raw pointers.
Constructors, owned object/string results, reference-count cleanup, properties,
signals, checked casts, async calls and nonleading receiver conventions require
more binding and ownership information and remain explicit.

## Validation and limits

`test/vala-semantics-test.ts` covers portable semantic and negative cases. The
new `test/bin/vala-semantics` fixture supplies actual valac C/GIR/VAPI metadata
and native integration contracts. On Darwin arm64 with valac and GLib installed,
run the compiler/runtime check after `make`. The same target runs in macOS CI
after `make test`; it decompiles actual fixture wrappers before compiling and
executing them, and checks installed GObject GIR/VAPI bindings from Homebrew:

```sh
make -C test vala-runtime
```

The renderer preserves visible low-level fallback when the shared structurer
cannot recover control flow. Selecting Vala does not promise that every raw
pointer, runtime helper or unstructured function recompiles as source Vala. In
particular, stripped native binaries without source binding metadata do not
provide enough evidence to invent classes or instance methods.

Primary references:
[GLib `g_strcmp0`](https://docs.gtk.org/glib/func.strcmp0.html),
[Vala expressions](https://gnome.pages.gitlab.gnome.org/vala/manual/expressions.html),
[Vala C binding attributes](https://gnome.pages.gitlab.gnome.org/vala/manual/attributes.html),
and the locally generated GIR/VAPI and installed `glib-2.0.vapi`,
`gobject-2.0.vapi` and `gio-2.0.vapi` used by the compiler/runtime check.
