# Vala delegate fixture

Generated with valac 0.56.19 and GLib 2.90.1 on macOS arm64:

```sh
valac --ccode --library=callable-vala --header=callable-vala.h callable-vala.vala
valac --library=callable-vala -g -X -dynamiclib -X -O1 \
  -o callable-vala-darwin-arm64.dylib callable-vala.vala
```

The checked-in C/header/VAPI record actual compiler output. `Transform` is a
Vala targeted delegate: its callback receives `(gint, gpointer)`, and its
wrapper receives separate code/target arguments. `PlainTransform` uses
`has_target=false` and its callback receives only `gint`. The native wrapper
prepares its integer argument using `mov w0, w2`, which must not require a
64-bit pointer-width copy.

A C callback plus userdata can have the same native types as a Vala delegate.
The adapter therefore retains both explicit callback arguments when it has only
C/DWARF evidence. Portable unit tests supply explicit source-level association
metadata and cover a configurable target position, replaced targets, partial
code writes, and targetless delegates. A suffix such as `_target` is never
proof. An ingestion layer for VAPI association facts is a separate step; this
fixture does not pretend the C ABI encodes that information.

radare2 6.2.2 loses subroutine-type parameters and imports both callback aliases
as `gint (*)()`. Those unknown-arity calls remain raw. The DWARF parser repair
in the sibling radare2 repository preserves the distinct C prototypes, but
cannot invent the Vala association absent from them.
