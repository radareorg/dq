# Vala semantic fixture

New fixtures compiled with valac 0.56.19, Apple clang 21 and GLib 2.90.1 on
Darwin arm64. The source emits nullable string equality/inequality, an instance
method with a custom native name, a static function whose first argument has the
owner type, and a method taking nullable string/bool and returning bool. The
generated C, header, VAPI, GIR and dSYM metadata are retained for provenance.

Original commands, run in this directory:

```sh
valac --ccode --library=vala-semantics --header=vala-semantics.h --gir=ValaSamples-1.0.gir vala-semantics.vala
MACOSX_DEPLOYMENT_TARGET=14.0 valac --library=vala-semantics -g -X -dynamiclib -X -O1 -X -fno-inline -X -fno-optimize-sibling-calls -o vala-semantics-darwin-arm64.dylib vala-semantics.vala
MACOSX_DEPLOYMENT_TARGET=14.0 valac --library=vala-semantics -g -X -dynamiclib -X -O1 -X -fno-inline -o vala-semantics-tail-darwin-arm64.dylib vala-semantics.vala
```

Do not rebuild committed fixtures. New compiler experiments must use new paths.
The ordinary-call fixture disables sibling-call optimization so the initial
method contract exercises call argument/type recovery. The separate optimized
tail-call binary preserves the discovered external-tail-branch control-flow case
for independent repair; it is not a substitute for the ordinary-call contract.
Inspect `dbg.sample_use_counter` in each binary to compare them.

`vala-method.yaml` imports the actual generated GIR and VAPI. The matching
unknown-binding contract omits binding metadata and requires the original native
call and receiver argument. Static and mismatched owner cases are also tested
portably. The generated source compiler/runtime check lives in
`test/scripts/check-vala.ts`.
