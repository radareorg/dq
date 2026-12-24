# r2dq test suite

Use radare2 from its current `master` branch. The minimum supported version is
6.2.7. The metadata tests require the function-attribute changes after 6.2.6. CI
builds radare2 from git on Linux and macOS. `make test` rejects versions below
the minimum before running the suite.

The suite includes three kinds of tests.

- **Unit tests**: `test/*-test.ts`, pure TypeScript, no radare2. Run with
  `make unit`. Each file is standalone; it passes when it exits 0.
- **Integration tests**: YAML specs in `test/bin/<dir>/<name>.yaml`. Each spec
  decompiles one function of one binary with `pdq` and checks the output against
  a human-readable contract. Run with `make integration`.
- **Runtime tests** compile and run recovered code, including complete C
  programs. They run as part of `make test`.

## Recompilation roundtrips

Run `make test-roundtrip` from the repository root to build the plugin and run
just these tests. Use `make test-roundtrip ROUNDTRIP="cpp swift"` to select
languages. The default runs `c`, `cpp`, `swift` and `go`. Override
`CC`, `CXX`, `SWIFTC` or `GO` to choose compilers.

Run `make test-roundtrip ROUNDTRIP="java kotlin"` to include only the JVM
tests. Each language can also run separately. Both need a JDK (`JAVAC` and
`JAVA`), and Kotlin also needs `KOTLINC`. The tests compile redirected
`pdq` and `pdql` output from the committed DEX examples and a fresh Java
class. The same Java callers check both versions with assertions enabled.
See [Java and Kotlin recompilation](../doc/recompile.md#java-and-kotlin).

After building the plugin you can also run `make roundtrip` from `test/`.

[check-roundtrip.ts](scripts/check-roundtrip.ts) redirects the output of
`pdq main` or `pdql` with `pdqe.recompile=true` to `.out/roundtrip/`. It
compiles the emitted file unchanged as C11 or C++17 at `-O0` and `-O2`, as
Swift at `-Onone` and `-O`, or as Go with `-gcflags='-N -l'` and the default
optimizations. C, C++ and Swift warnings fail the build. Each executable has
a three-second timeout.
The directory keeps the emitted sources and executables for inspection.

The suite decompiles both Mach-O and ELF inputs on each host. It checks the
native original when available and verifies the same stdout, stderr and exit
status for each rebuilt program. Cases cover greetings with and without
arguments, branches, loops, `exit(-1)` and `strlen`.

The suite also compiles source fixtures for the host and compares each rebuilt
program with that original. These cover recursive Fibonacci, a chain of helper
functions, dense switches, fallthrough, `memset` and `memcpy`, mixed `printf`
arguments, structs passed by value and by pointer, and a nested struct used
alongside a stack array. The switch and buffer tests exercise every value of
`argc & 7`. The struct cases use debug information for field layouts.
On Darwin ARM64 the suite also compiles ten C functions at `-O0` and `-O2`
and compares their rebuilt results on 1,024 inputs per build. They cover
dead arithmetic, cancelling operations, reachable and impossible branches,
signed comparisons, byte loads, division and a string scan.
Only trusted repository fixtures are executed.

C++ tests cover a complete greeting, two overloads and a mutable counter.
The counter methods compile against the same header and test driver as the
original. Swift tests run a classifier and two builds of `bin/swift/main.swift`
recovered from checked-in Mach-O files on every host. The CLI fixtures use
`swiftc -module-name main -target arm64-apple-macosx15.0` with `-Onone`
and `-O`. They cover argument selection, EOF, UTF-8 byte arrays, an iterator
loop and the optimized byte comparisons. The tests compare the rebuilt
programs' output and exit status with the fixture expectations and also run
the original binaries on macOS ARM64.

Run `make swift-objc-runtime` from this directory on macOS ARM64 after
building the plugin. The [Objective-C bridge check](scripts/check-swift-objc.ts)
builds synthetic libraries in a temporary directory, resolves function
addresses before stripping local symbols and tests both ordinary calls and
tail branches with relocations enabled and disabled. It recompiles the
recovered Swift wrappers from both builds and compares their results with
the source methods, including integer limits and negative weights.

On macOS ARM64 with Swift 6, run `make swift-errors-runtime` from this
directory after building the plugin. The [error check](scripts/check-swift-errors.ts)
builds an optimized synthetic library, locates each wrapper with `nm` and
decompiles it with relocations enabled and disabled. It recompiles the
recovered wrappers at `-Onone` and `-O` with the original helper functions.
The driver compares values, thrown cases and the order of calls on eight
inputs. These include a first-call failure and a wrapping sum that makes
only the second call throw. The [instruction tests](swift-errors-test.ts)
also change the error branch, register saves, release target and enum
case order. The [signature tests](swift-throws-test.ts) check explicit
prototypes, unrelated uses of `x21` and diagnostics for unhandled paths.

On macOS ARM64, run `make swift-metadata-runtime` from this directory
with a radare2 build that exports `swiftSlot`, `swiftRelativeSlot` and
`swiftOverride` in `icj`. The [metadata check](scripts/check-swift-metadata.ts)
builds a synthetic Swift program and a separate library with library
evolution enabled. It strips a copy of the program and checks the recovered
witnesses and class overrides with relocations enabled and disabled.
It recompiles the getters, iterator, virtual calls and superclass call.
Inputs include integer limits, signed zero, a NaN payload, empty collections,
optional strings and both base and subclass instances.
The [protocol tests](swift-protocol-slots-test.ts) cover indirect
descriptors, edited pointers and conditional and retroactive records.
The [dispatch tests](swift-virtual-call-test.ts) check shared targets,
register clobbers, runtime bounds and extra effects. The
[witness tests](swift-witness-getter-test.ts) check register widths,
field offsets, tag transfers and retain calls.

[swift-regions.ts](scripts/swift-regions.ts) supplies synthetic ARM64
instructions and switch tables to the decompiler. Its Swift driver checks
the order of calls and stores for all 256 flag masks, five first-switch
inputs and three second-switch inputs. It also checks nine combinations
of loop counts and selectors, including an exit from inside a case.
Inspect `.out/roundtrip/swift-regions.swift` to see the emitted functions
and their driver together.

On macOS ARM64, [the recursive fixture](bin/roundtrip/recursive) compares
ten recovered functions with an optimized Swift build. The driver
records calls with their arguments so that repeated or reordered child
evaluations change the output. It tests zero and negative scale factors,
integer overflow, and empty cases that share a tag. Inspect
`.out/roundtrip/swift-recursive.swift` for the recovered switches.
[The graph tests](swift-recursive-test.ts) vary block order and check
that inconsistent loads, branch targets and call arguments stop recovery.

[The string fixture](bin/roundtrip/strings) rebuilds eight Swift functions.
Its driver supplies a plain enum so only the recovered `init?(rawValue:)`
can construct a case from text. It compares precomposed and decomposed
Unicode, empty and long literals, keys sharing their first eight bytes,
and two distinct miss paths. In the hash test, `"a"` and `"e"` match,
`"i"` collides with both, and `"b"` enters another bucket. The driver
counts calls to the hash helper. The [dispatch tests](swift-string-dispatch-test.ts)
also check that an invalid result tag leaves a diagnostic and the lookup.

The two Mach-O crackmes in `bin/roundtrip/` are separate roundtrip inputs.
The C build uses `crackme.c` with `-O2 -fno-builtin-strcmp`. The Swift build
uses the same source as [the Swift CLI](bin/swift/main.swift) with module
name `crackme`. Both tests recover the helper and `main` together. They check
the prompt, accepted and rejected inputs, EOF, line endings, and usage errors
on the correct output stream. Select both with
`make test-roundtrip ROUNDTRIP="c swift"` from the repository root.

On macOS ARM64, two standalone Swift programs exercise `print`
with one inline string and default or custom separator and terminator arguments.
A separate driver compares wrapping arithmetic, signed comparisons, Unicode
strings and a closure with the original over inputs including `Int.min` and
`Int.max`.

Run `make test-roundtrip ROUNDTRIP=go` for Go alone. The tests build fresh
host binaries with cgo disabled. They recover a stripped hello-world program,
a call from `main` to a helper, and three functions linked with a separate
driver. The driver exercises recursion, a loop and a sparse switch for every
integer from -12 through 15. A second driver supplies the struct declaration
and checks struct arguments and returns, embedded NUL and Unicode bytes,
multiple results, slice capacity and clearing a subslice without changing
adjacent bytes. The channel and map driver checks blocking and nonblocking
operations, closed and nil channels, missing keys, stored zeroes, deletion
and clearing. The suite compares Go's builtin `println` output on stderr as
well as stdout and exit status. It also checks the generated files with
`go vet -unsafeptr`. These fixtures need Go 1.21 or later for `clear`.

To add a checked-in binary, add a `fixtures` entry with its filename stem,
arguments and expected output and status. For a source-only program, add its
path and compiler flags to the program list. List helper symbols in dependency
order in `targets` so their definitions appear before `main`.

## Differential check

`make differential` decompiles each fixture, compiles the recovered C with
the host compiler and compares it with the source on 4,000 inputs. Every
selected function must compile and match on every input.

| Corpus | Targets | Levels | Cases |
| --- | --- | --- | ---: |
| [40 functions](bin/differential/differential.c) | x86-64, AArch64 | O0, O2, Os | 240 |
| [10 word operations](bin/differential/word/word.c) | RV32, MIPS32 little-endian, PowerPC32 big-endian | O2, Os | 60 |

The default run checks 300 cases. The new objects were built with Zig 0.17.1.
Use current radare2 git with the MIPS operand fixes (`3536174b9a`) and RISC-V
input and shift fixes (`c1de1744b3`, `3e42a72c9d`).
The compiler treats uninitialized reads as
errors. Use `--audit` to group failures by diagnostic and decompiler warning.

    make differential DIFFERENTIAL=x86_64-O2:f_gcd
    make differential DIFFERENTIAL=f_word
    make differential DIFFERENTIAL=--audit
    deno run -A scripts/check-differential.ts --show f_gcd    # print the C too

Add a function to `differential.c` and run `make` there to extend the corpus.
Give it a result for every input, without undefined behaviour.

## Compare installed C and C++ builds

On macOS arm64, run this optional check from the r2dq root. Use a radare2
checkout with headers matching the installed library. The last argument adds the
C++ checks and can be omitted.

```bash
make
deno run --allow-read --allow-write --allow-run --allow-env \
  test/scripts/check-r2-native.ts ../radare2 \
  "$HOME/.local/lib/libr_util.dylib" \
  "$HOME/.local/share/radare2/r2pm/git/r2ghidra/src/core_ghidra.dylib"
```

The script looks up symbols with `nm` and runs `r2 -NN` so an installed plugin
cannot take over `pdq`. It enables casts and compiles the recovered code with
UBSan at `-O0` and `-O2`. The twelve C functions cover memory, ranges,
allocation, and cleanup. Only `r_mem_zero` gets an explicit declaration in
radare2 to verify that `afsj` resolves the Mach-O symbol. The harness binds
local allocation helpers to `r_new0` and checks the resulting lists and string
buffers. It records which pointers `r_strbuf_fini`, `r_queue_free`, and
`r_stack_free` release. A callback matching the inferred machine signature
checks stack traversal and order. Three C++ predicates use a two-word
model of `ghidra::Address` and the comparisons from `address.hh`. The C++ checks
also build three cleanup methods in a temporary library at both optimization
levels and verify return values, calls to `free` and object state.

## Native TypeScript

Build CFabric in `../cfabric` or pass `CFABRIC=/path/to/cfabric`. From the
r2dq root, run `make test-cfabric`. This optional check is separate from
`make test` and needs no radare2 host.

The target compiles the interface and ambient declaration files listed in
`CFABRIC_DECLS`. It then runs `delimited-text-test.ts` and `scripts/cfabric.ts`
under Deno and CFabric's native JIT. Each test compares the JIT output with
Deno, both with and without optimization. These programs import the production
delimiter parser, function attribute decoder, IR operator tables and integer
semantics directly. BigInt results are compared as decimal or hexadecimal
strings to preserve all bits, including values wider than 64 bits.

## Adding a test program

```bash
make add NAME=nested-loop     # scaffolds bin/nested-loop/{nested-loop.c,nested-loop.yaml}
$EDITOR test/bin/nested-loop/nested-loop.c
$EDITOR test/bin/nested-loop/nested-loop.yaml
make integration FILTER=nested-loop
```

The program is compiled on the fly with the host compiler (`CC` env var to
override) into `test/.build/`. Decompiler output for every run is saved to
`test/.out/<name>.out` for inspection.

## Spec format

```yaml
# One-line comment saying what this exercises.
program: loop.c # compile this source on the fly...
cflags: [-O1] # ...with these flags (default none beyond -std=c99)
# OR, instead of program:
binary: loop-{platform} # use a prebuilt binary ({platform} = darwin-arm64 etc.)
function: main # symbol to decompile (default: main); may list
# candidates: "sym.fib sym._fib" (linux/darwin)
analyze-tail-calls: false # optional override for radare2's anal.jmp.tailcall
command: pdqa # optional pdq/pdqa/pdqo/pdql/pdqc/pdqj; default pdq; excludes script
targets: [0x1000, 0x2000] # optional selection for command: pdql
status: broken # ok (default) | broken (XFAIL: run, report, don't fail CI)
skip-if-missing: true # skip when the binary doesn't exist (system binaries)
requires-plugins: [arch:hbc.arch, bin:hbc.bin] # optional r2 plugin dependencies
on: darwin # skip unless the platform name contains this
broken-on: linux # XFAIL (like status: broken) only where the platform name matches
binary-sha256: <hex> # one digest or a list of builds with the same offsets
golden: true # also diff output against golden/<name>.<platform>.c
lang: vala # optional renderer override
script: ../../../examples/scripts/call-report.js # optional invocation-local pdq script
config: # optional known pdqe settings, with their declared primitive types
  vala.gir: Library-1.0.gir # relative to this spec's directory
  vala.vapi: library.vapi # matching Vala source bindings
  lift.callables: true
immediate-hints: # optional ahi hints at byte offsets from the selected function
  - { offset: 4, base: 10 } # signed decimal; base 11 is ahi 10u
checks:
  - has: "Count %d" # substring must appear
  - lacks: "goto" # substring must NOT appear
  - matches: i\s*=\s*0 # regex must match (multiline)
  - lacks-match: \bw\d+\b # regex must NOT match
  - count: { matches: '\bcase\b', min: 5 }
  - any: # tolerate equivalent constructions: one must hold
      - matches: \bfor\s*\(
      - matches: \bwhile\s*\(
  - all: # group that must hold together (useful inside any)
      - matches: \bif\s*\(
      - matches: \belse\b
  - has: "w0" # a check can be arch-scoped with "on":
    on: arm64 # only evaluated when the platform contains "arm64"
```

Design intent: checks state the **contract** — what must survive decompilation
(literals, calls, conditions, structure) and what must never appear (raw
registers, gotos, malformed tokens). Use `any:` to tolerate legitimate variation
in construction; keep exact-output pinning to `golden:` files, which are easy to
regenerate with `make update` when an improvement changes output.

When the decompiler cannot handle a program yet, commit the spec anyway with
`status: broken`: it runs on every CI pass, reports XFAIL, and flips to a loud
XPASS message the day it starts working.

The YAML dialect is the small subset implemented in `harness/yaml.ts` (2-space
indent, inline `[a, b]` / `{k: v}`, quoted strings, comments). It errors loudly
on anything it does not understand.

`config` rejects unknown keys, incorrect value types and command metacharacters.
Only `vala.gir` and `vala.vapi` receive spec-relative path resolution; other
values retain the normal plugin setting semantics. This provides explicit source
metadata without embedding arbitrary radare2 commands in a test spec.

`requires-plugins` checks radare2's loaded plugin inventory before decompiling.
Missing optional plugins produce an explicit skip; failed inventory queries and
decompiler failures still fail the run. The Hermes contracts use genuine HBC and
require r2hermes. CI installs it; a local base radare2 installation can run the
remaining contracts without it.

On Darwin arm64, `make -C test vala-runtime` additionally compiles and executes
recovered Vala fixture functions. It requires valac and GLib/GObject GIR/VAPI
metadata (`brew install vala`) and runs in macOS CI after the ordinary suite.

## Golden files

`golden: true` diffs normalized output (trailing whitespace stripped, blank runs
collapsed) against `bin/<dir>/golden/<name>.<platform>.c`. Only enable it for
programs whose output should be stable; contract checks are the primary gate.
Regenerate with `make update` and review the diff in git.

### DEX execution checks

Run `make -C test java-runtime` from the repository root with a built
plugin and JDK. It compiles the recovered method with a minimal Log stub
and checks both division paths, including the number of cleanup calls.

`make -C test kotlin-runtime` uses `kotlinc` and `kotlin` to execute
Point equality and both division paths. Use `make -C test jvm-runtime` for both.

### Roundtrip quality measurements

Set `ROUNDTRIP_METRICS=1` on a roundtrip run to write
`test/.out/roundtrip/quality.jsonl`. The first line counts physical lines in
tracked TypeScript under src. Each following line records a recovered program,
its language and the number of optimization modes built and matched against
the original. Failed builds and mismatches are recorded before the suite stops.
Time covers the r2 process, analysis and decompilation. Compare identical
fixtures, hosts and plugin builds. Counts of unresolved markers, helper names,
temporary names and casts are textual indicators for review. A cast can be
necessary. A missing row means the program did not reach recompilation.

Use `make -C test roundtrip ROUNDTRIP=go GO_ROUNDTRIP=slices` to run only
the Darwin ARM64 slice fixture. It checks bounds, nil slices, capacity,
aliasing and append. It compares observable writes after append and leaves
the compiler free to choose a growth capacity.

### Managed binary roundtrips

Run `make -C test csharp-binary` with Mono and mcs, or
`make -C test dart-binary` with the Dart SDK on Darwin ARM64.
Both targets build fresh inputs in temporary directories, find methods
by symbol and recompile the output of pdql. Both check integer boundaries,
and the Dart driver also supplies null to the optional argument cases.
Dart requires an SDK with dartaotruntime beside the dart executable
and AOT snapshots with named local symbols. These opt-in checks complement
the typed AST cases in `make -C test managed-runtime`.

For native IL2CPP, provide an ARM64 Unity binary with adjacent
`global-metadata.dat` and the r2unity core plugin. From the project root run

```sh
IL2CPP_BINARY=/path/to/UnityFramework \
R2UNITY_PLUGIN=/path/to/core_r2unity.dylib make -C test il2cpp-binary
```

This opt-in check uses the flags and method comments from `r2unity-s*`
for six UnityEngine.Mathf methods. It requires the float and int overloads
of Min, Max and Clamp with standard argument names. Mono runs the recovered
C# against reference expressions, including NaN, infinities and signed zero.
It does not launch Unity or require a committed copy of a Unity project.
