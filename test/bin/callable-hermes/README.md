# Hermes callable fixture

`callable-hermes.hbc` is genuine HBC version 96 compiled from the adjacent
source using the official
[facebook/hermes v0.13.0 release](https://github.com/facebook/hermes/releases/tag/v0.13.0)
Darwin CLI archive. That archive's `hermesc -version` reports Hermes 0.12.0.

```sh
hermesc -O -emit-binary -out callable-hermes.hbc callable-hermes.js
hermesc -O -dump-bytecode callable-hermes.js
```

The fixture distinguishes unbound calls, object-method calls, explicit `.call`
receiver binding, constructors, and a captured callback. Its compiler is only
needed to regenerate this new fixture, not to run tests. Native callable lifting
is independent of existing Hermes callee/receiver semantics. Portable tests map
real OPEX call operands and execute generated JavaScript with the toggle enabled
and disabled. The HBC integration requires the optional r2hermes architecture
and binary plugins. CI installs r2hermes and verifies both plugins load before
running the contracts. Local base radare2 installations skip those contracts
explicitly when the optional plugins are absent.

The real-bytecode contracts cover plain, method, explicitly bound, constructor,
and capture-environment calls. Run `make -C test hermes-runtime` with Node and both plugins installed. The first four generated functions are
executed alongside the original source with strict callbacks to verify receiver identity, argument values and constructor return semantics.
Capture construction and VM object selection remain explicit helper operations;
the tests do not invent a source capture layout.
