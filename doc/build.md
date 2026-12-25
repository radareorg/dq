# Building and installing r2dq

Run the commands below from the repository root. The standard plugin and the
[hybrid CFabric plugin](#hybrid-cfabric-plugin) provide the full
[command set](commands.md). The [native build](#native-cfabric-plugin)
is an experimental subset.

## Standard plugin

Use radare2 6.2.7 or later with `r2pm` and Make. Install the compiler once
with `r2pm -ci r2frida`. Then build and try the plugin without installing it.

```sh
make
r2 -NN -e bin.relocs.apply=true -i ./r2dq.r2.js -qc 'aaa;pdq main' test/bin/hello-world/hello-linux-x64
```

`make` builds `r2dq.r2.js`. Use `make debug` for an uncompressed bundle
with source maps. For automatic loading, run `make user-install` after building
and start a new r2 session. This also removes the old `reflow.r2.js` bundle
from the user plugin directory. Use `make user-uninstall` to remove both.

See the [test suite](../test/README.md) for test dependencies and the
[solver setup](contracts.md#build-and-select-radius2) for optional verification.
Run `pdq-v` to print the version embedded in the loaded bundle.

## Releases

Set `VERSION` in `src/version.ts`, commit that change, and push a matching tag:

```sh
git tag v0.1.0
git push origin v0.1.0
```

The release workflow checks that the tag matches `VERSION`, builds and tests
`r2dq.r2.js`, and attaches it to the GitHub release. The artifact reports the
same version through `pdq-v`.

## Hybrid CFabric plugin

Build the sibling [CFabric](https://github.com/lasarux/cfabric) checkout
with `make -C ../cfabric`. Use a version with `cfabric-ts.h`, plus a C compiler,
`pkg-config`, matching radare2 development headers, `xxd` and r2frida-compile.
Override `CFABRIC` and `CFABRIC_INCLUDE` to use another compiler and header path.

```sh
make cfabric
make run-cfabric FILE=/bin/ls
```

In an existing r2 session, load `build/cfabric/core_r2dq_cfabric.dylib` with
`L /absolute/path/to/core_r2dq_cfabric.dylib` (use `.so` on Linux).
Run `aaa`, then `pdq main` or `pdqj main`. Both builds use the same commands.
The shared library registers `pdq` through the r2 command API and takes
precedence over the JS plugin while loaded. Check `pdq?` for the CFabric
banner or `Lcc pdq` for the registered command. Use `L-r2dq_cfabric` to
unload the library and return to the JS plugin if loaded. For automatic
loading, use `make user-install-cfabric` and `make user-uninstall-cfabric`.

This is a hybrid build. CFabric compiles the TypeScript command entry and
the function attribute decoder used by `pdqinfo`. A C shim exposes the
`RCorePlugin` and passes a borrowed session handle to TypeScript. The library
embeds the decompiler compiled by r2frida-compile and starts a private
JS session on first use. On macOS it uses the system JavaScriptCore framework.
Other hosts use r2's QuickJS runtime. To use the same runtime as the standard
plugin on macOS, run `make cfabric CFABRIC_ENGINE=qjs`. Full native compilation
still needs more TypeScript class support. The library can run without
installing the JS bundle.

### Hybrid plugin tests and timing

The JavaScriptCore backend in `src/r2/NativeAnalysis.ts` reads function records,
instruction operands, enum members and selected type database rows through the
plugin's `RAnal` bindings. It still uses `agfj` for the graph and references,
and falls back to `aoj` when the direct decoder cannot provide a complete
result.

`make test-cfabric-plugin` compares the two plugins on a checked-in executable
and checks native metadata, command dispatch in both load orders and reloading.

`make bench-cfabric-plugin` times `pdqj main` in both builds on two small
fixtures. Set `BENCH_CMD=pdq` to time plain text at `main`. Add
`BENCH_FILE=/bin/ls` to include a larger executable with a resolvable `main`. To
compare two shared builds, first save the old library in a separate directory,
then pass its path as `BENCH_BASE`. The benchmark runs `aaa` before timing,
alternates the plugin order in fresh r2 sessions and checks that every pair
returns the same output. It reports median load, first-call and repeat times
using r2's `?t` timer. Compare load plus first call to account for lazy engine
startup. By default the metadata benchmark compares `pdqinfo` reading the
function directly from `RAnal` with a test-only QuickJS command decoding the
same attributes via `afij`.

## Native CFabric plugin

With the sibling CFabric checkout at `706398c6` or later, run

```sh
make cfabric-native
make test-cfabric-native
```

Load `build/cfabric/native/core_r2dq_cfabric.dylib` with `L` (use `.so` on
Linux). Load only one CFabric plugin at a time. Try `pdq`, `pdqj` or
`pdqinfo` at an analyzed function, or use `pdq @ sym.func`. The plugin
reads the block and its ESIL directly from radare2. CFabric compiles the
TypeScript expression recovery, IR operands and integer constant folding
ahead of time. This target embeds no JS bundle and has no JS fallback.

The current subset handles one block of up to 32 instructions ending in a
return. It recognizes unsigned register expressions returned in ARM64
`w0` or `x0` and SysV AMD64 `rax`. Simple assignments use a short path.
For nested arithmetic, temporary registers and compound assignments, the
plugin runs the production ESIL parser and evaluates the resulting IR.
It rejects calls, memory accesses, branches and other unsupported effects.
Use the standard or hybrid build for the complete decompiler.

### Native tests

`make test-cfabric-aot` compares integer constant folding under Deno
and in standalone native executables with
optimizations enabled and disabled. It also compiles the address-range checks
from `Radare2Client` to a single object, verifies it has no undefined symbols,
and runs it after linking with the system C compiler.

The following targets compare native output with Deno. Run them with
`make` and the indicated CFabric revision or later.

| Target | CFabric | Coverage |
| --- | --- | --- |
| `test-cfabric-ir` | `9b5471e6` | IR memory references, block creation, edges, traversal and text output. The compiler skips the unused `IRSerializer` namespace, so this test excludes JSON serialization. |
| `test-cfabric-esil` | `6c2eb9e0` | ESIL arithmetic, loads, multiple assignments and invalid input in standalone executables. |
| `test-cfabric-operations` | `504994d5` | Disassembly and ESIL parsers together on structured operands, display text and branches. |
| `test-cfabric-ast` | `a1c91997` | Construction, cloning, visitor dispatch and rendering with the node classes in `HighLevelAST.ts`. |
| `test-cfabric-swift` | `a76e640a` | Swift demangling, parameter and return types, and fallback for malformed symbols. |
| `test-cfabric-defs` | `45e2cd5b` | Reaching definitions at CFG joins, loop replay and overlapping registers. |
| `test-cfabric-memory`, `test-cfabric-dce` | `79f5f1f0` | Memory lifting and dead code elimination. |
| `test-cfabric-switch`, `test-cfabric-storage` | `f36e5760` | Jump tables, signed offsets, register and memory identity, partial overlaps and address wraparound. |
| `test-cfabric-tables` | `a58a2bd8` | AST traversal and read-only table recovery. Requires a newer compiler than the CI pin. |

CI runs `make test-cfabric-parity` with optimizations on and off. Its eleven
comparisons include integer folding and all rows above except the last.
