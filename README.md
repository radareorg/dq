# r2dq

![dqlogo.png](dqlogo.png)

The ESIL-based decompiler for radare2

**NOTE** this is currently an experimental plugin, consider it broken and
unusable unless you care about contributing or having fun.

Recent improvements have been made to the ESIL parser, enhancing memory
reference handling and control flow operations.

--pancake

## Assembly contracts

Check preconditions, return values, postconditions and register independence
on AArch64 functions and RV64 arithmetic leaves using Deno, radare2 and
a build of radius2 with `--solve`.

```sh
src/verify/main.ts hex://00040011c0035fd6 0 examples/contracts/increment.json
```

Inside radare2, use [`pdqv?`](doc/contracts.md#run-inside-radare2) for contract checks,
SMT export and standalone SAT queries.
See [Assembly contracts](doc/contracts.md) for the instruction subset,
counterexamples and replayable SMT queries. The [verification checklist](doc/verification-plan.md)
covers memory, loops, calls, automatic inference and return equivalence.

## Installation

To compile this plugin you need r2frida-compile (`r2pm -ci r2frida`). Then you
can just build it and run the `user-install` target like this:

```bash
$ make
$ make user-install
```

`make` builds `r2dq.r2.js`. Use `make debug` to build an uncompressed bundle
with source maps. When upgrading, `make user-install` removes the old
`reflow.r2.js` bundle from the user plugin directory.

### Optional CFabric core plugin

The standard `make` and `make user-install` targets still build and install
`r2dq.r2.js`. For a shared library, build the sibling `../cfabric` checkout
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

### Experimental CFabric build without a JavaScript engine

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
It rejects calls, memory
accesses, branches and other unsupported effects. Use the standard or hybrid
build for the complete decompiler. `make test-cfabric-aot` compares the
production integer folder under Deno and standalone native executables with
optimizations enabled and disabled. It also compiles the address-range checks
from `Radare2Client` to a single object, verifies it has no undefined symbols,
and runs it after linking with the system C compiler.

With CFabric `9b5471e6` or later, `make test-cfabric-ir` also builds and
runs the production IR classes, including memory references, block creation,
edges, traversal and text output. The unused `IRSerializer` namespace is
skipped by the compiler. This test does not exercise JSON serialization.

With CFabric `6c2eb9e0` or later, `make test-cfabric-esil` compares the
production ESIL parser against Deno on arithmetic, memory loads, multiple
assignments and invalid input. It runs the parser as a standalone native
executable with optimizations on and off.

With CFabric `504994d5` or later, `make test-cfabric-operations` runs the
production disassembly and ESIL parsers together. It compares IR instructions
from structured operands, display text and branches with Deno's output.

With CFabric `a1c91997` or later, `make test-cfabric-ast` compares native
AST construction, cloning, visitor dispatch and rendering with Deno. This
standalone test uses the production node classes in `HighLevelAST.ts`.

With CFabric `a76e640a` or later, `make test-cfabric-swift` compiles the
existing Swift demangler test directly. It checks real Swift names, parameter
and return types, and the fallback for malformed symbols.

With CFabric `45e2cd5b` or later, `make test-cfabric-defs` runs the full
reaching-definitions test, including CFG joins, loop replay and overlapping
registers.

With CFabric `79f5f1f0` or later, `make test-cfabric-memory test-cfabric-dce`
also checks memory lifting and dead code elimination against the existing
TypeScript tests.

With CFabric `f36e5760` or later, `make test-cfabric-switch` runs the full
switch recovery test, including jump tables and signed offsets.
`make test-cfabric-storage` compares register and memory identity, partial
overlaps and address wraparound. CI runs `make test-cfabric-parity` for all
eleven comparisons with optimizations on and off.

With CFabric `a58a2bd8` or later, `make test-cfabric-tables` also exercises
the AST traversal and read-only table recovery pass. This test needs a
newer compiler than the version pinned in CI.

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

## Usage

When installed, the plugin provides the `pdq` command:

```bash
[0x00000000]> pdq?
pdq             # decompile the current function
pdqa [target]   # show assembly and decompiled code side by side
pdql [targets]  # decompile selected functions, or all if omitted
pdqc [target]   # show the selected language's includes or imports once
pdqo            # show source offsets
pdqj            # emit JSON
pdq. script.js  # run a decompiler script on the current function
[0x00000000]>
```

`pdqa` compares the current function's assembly and recovered source. Use
`pdqa main` (or an address) to select another function. Instructions absorbed by
decompilation remain visible on assembly-only rows. C-family renderers with
source locations align statements with their original instruction addresses;
other renderers show independent columns. JSON and S-expression output remains
machine-readable without assembly columns. The previous all-functions command is
now `pdql` (matching radare2's `pdcl`).

Pass space-separated addresses, flags or compact r2 numeric expressions to
decompile a selection in one invocation:

```text
pdql 0x1000 0x2000 0x3000
pdql main sym.helper
```

The list is resolved before decompilation, preserves your order and emits each
function once. Addresses inside a function select that whole function. Bare
`pdql` still decompiles every discovered function. Selected functions share
metadata reads; each body is analyzed independently by the decompiler. `pdq`
uses the functions and types already present in the session. Run `af`, `aaa` or
any other desired radare2 analysis explicitly beforehand; decompilation does not
run radare2 analysis or type inference automatically.

Use `pdq* main` to print [analysis commands for replay](doc/analysis-export.md)
without changing the session. Use `pdq** main` to preview only missing analysis
facts and conflicts. Ordinary decompilation is read-only by default.
Use `pdqe.export=safe` to fill missing analysis facts.

Decompiler settings live under `pdqe` and use dot syntax exclusively:

```bash
pdqe                 # list all settings
pdqe.lang            # show the current output language
pdqe.lang=objc       # render Objective-C message syntax over the C backend
pdqe.lang=swift      # set the output language
pdqe.lang=rust       # render Rust and recover supported print!/println! calls
pdqe.lang=go         # render Go; use i:go apply for native Go symbols
pdqe.lang=java       # render DEX methods as Java source
pdqe.lang=kotlin     # render DEX methods as Kotlin source (recovers kotlinc idioms)
pdqe.lang=json       # export the structural AST as JSON (distinct from pdqj)
pdqe.lang=sexp       # export the structural AST as Scheme-readable S-expressions
pdqe.lang=?          # list valid output languages
pdqe.export=false    # preview, safe, or force (true aliases force)
pdqe.export.analysis=true # add missing analysis facts when export is enabled
pdqe.color=false     # disable syntax highlighting (enabled by default)
pdqe.includes=true   # show includes, imports and package declarations (default off)
pdqe.recompile=true  # prepare C, C++, Swift or Go for recompilation (default off)
pdqe.casts=true      # show scalar casts in C output (default off)
pdqe.deadcode=false  # preserve dead stores and counters
pdqe.elide.arc=false # preserve ARC and exclusivity calls
pdqe.gotos=auto      # structure remaining jumps according to the renderer
pdqe.inline.gotos=1  # inline goto tails containing at most one statement
pdqe.inline=true     # expand calls to functions marked with afia+ inline
pdqe.lift.callables=false # keep native code/context call ABI arguments
```

Call inlining is disabled by default. Mark an analyzed callee with
`afia+ inline @ child`, then use `pdqe.inline=true` and `pdq @ caller`. Clear
the mark with `afia- inline @ child`, or disable expansion with
`pdqe.inline=false`. The attribute is read from radare2's function metadata, so
this requires a radare2 version that supports `afia` and the `inline` field.

Expanded calls capture each argument once and give parameters, locals and labels
distinct names at each call site. Callee returns continue in the caller; `pdqo`
and `pdqa` retain callee instruction addresses. Recursive and indirect calls,
missing bodies, incomplete lifting, unbound register inputs and
unbound/mismatched arguments remain calls. Expansion is bounded to 16 active
functions and 128 call sites per function. Calls in loop headers,
short-circuit/conditional expressions and expressions whose evaluation order
cannot safely be preserved also remain calls. Early returns use exit labels in
C, C++ and Objective-C; other source renderers only expand callees with a single
final return. Exception regions are not expanded.

Available keys include `debug`, `lang`, `color`, `includes`, `recompile`, `casts`, `passes`,
`humanize`, `deadcode`, `elide.arc`, `inline`, `gotos`, `inline.gotos`, `lift.callables`,
`analysis.reachingdefs`, `analysis.loops`, `analysis.facts`, `export`, and `output.format`.

Use [external facts](doc/facts.md) to supply entry register hints or annotate
a function with debugger, r2frida and trace samples.

`pdqe.gotos=auto` eliminates local jumps for Swift, Python, JavaScript, Java,
Kotlin, Dart, Rust and Vala. Other renderers keep their usual output. Set
`pdqe.gotos=false` to request the same pass for any renderer, including C.
Set `pdqe.gotos=true` to inspect the jumps left by normal structuring.
The pass prefers conditions, loops and scoped exits. More complex regions can
use a local `flowState` variable. Unknown destinations and transfers that
cannot safely be rewritten stay visible.

`inline.gotos` is the maximum number of simple statements duplicated from a goto
destination ending in `return` (default 5; use 0 to disable). Hermes uses a
default of 16 because one JavaScript expression typically expands to several
bytecode register assignments; an explicitly set value is always used as-is.

`casts` defaults to false. Set `pdqe.casts=true` when compiling recovered C.
This preserves integer conversions and supplies the argument widths expected
by literal `printf` formats. Memory access types and arithmetic helper bodies
remain explicit in either mode.

`color` defaults to true and applies radare2's `~:))` syntax highlighting to
text output when `scr.color` is enabled. JSON output (`pdqj`) stays uncolored.

Set `pdqe.includes=true` to print a header before the decompiled function.
Use `pdqe.includes=false` to hide it again. For a single function, `pdqc main`
requests the header without changing the setting. Each renderer chooses the
directives. C and C++ supply common standard headers, Objective-C adds Foundation,
Swift imports Foundation, and Vala uses GLib. Java and Kotlin derive `package`
and `import` lines from recovered classes. C# emits `using` directives and a
file-scoped `namespace` when known. Go uses package symbols and recognized
imports. The suggested dependencies can differ from the original source file.

`pdql` skips identical headers on consecutive functions. Header lines have no
instruction address in `pdqo` or `pdqa`. `pdqj` includes the header inside
its `code` string. Structural JSON and S-expression output ignore this setting.

`lift.callables` defaults to true. It controls recovery of native callable ABIs
and removal of proved hidden context arguments. Disabling it preserves the
original indirect target and machine arguments. Existing expression callees and
JavaScript receiver binding remain active in either mode.

### Swift values on ARM64

With `pdqe.lang=swift`, r2dq can follow a tuple or struct through a
direct return, a call and a shared continuation. For example, an optional
pair of `Double` values uses `x0` and `x1` for the two bit patterns and
the low byte of `x2` for the tag. A zero pair is distinct from `nil`.
When two paths feed one consumer, look for a single typed variable
assigned in both arms and passed to the consumer after the branch.

Recovery uses Swift symbols, struct field offsets and the register lists
in `afcrj`. It covers up to four direct pieces, including the optional
tag, with 64-bit integer and `Double` fields. Ambiguous symbols, missing
fields and register clobbers can prevent recovery. Check the incoming
paths at any `incomplete Swift value` diagnostic.

On Apple silicon, `make test-roundtrip ROUNDTRIP=swift` compiles the
[synthetic pair examples](test/bin/roundtrip/optional), decompiles them
with `pdql` and compares the rebuilt programs at `-Onone` and `-O` with
the original.

### Swift errors on ARM64

With `pdqe.lang=swift`, an unambiguous synchronous Swift symbol can supply
`throws` or a nominal error type such as `throws(Failure)`. The Swift calling
convention identifies `x21` as a separate error result. Each throwing call
defines a new value there. For example, when the first failure skips the
second call and both failures reach the return, r2dq can emit

```swift
func twice(_ arg1: Int) throws -> Int {
    return try checked(try checked(arg1))
}
```

Recovery checks the complete wrapper, including register saves, the
success and failure edges and the return. A handled error can become
`do`/`catch` or `try?`. A cleanup that runs on both paths and preserves
the result and error can become `defer`. For a small typed error enum,
the low byte of `x0` on failure can select a case of `switch error`.
On success the same register holds the full integer result.

These rewrites cover direct calls between free functions in the same
module with up to eight `Int` inputs. Supported wrappers return `Int`,
`Int?` or `Void`. A known throwing call whose error path remains unresolved
gets a diagnostic with the call address. Check the branch and register
writes there before relying on the output.

### Swift async entries and resumes

Swift symbols can distinguish an `async` entry from its await and suspend
resumes. A resume keeps its own address and register inputs. In particular,
`x20` can carry a child's error, so the entry's `self` binding does not
carry over.

For a nonthrowing `Int` leaf, r2dq recognizes a parent return through the
pointer loaded from `[x22 + 8]`. The result can be the input or a wrapping
addition or subtraction. A leaf can complete without an `await`.
An `unresolved Swift async continuation` diagnostic marks a transfer whose
destination still needs analysis. This includes executor hops and calls
where the child's success and error paths have yet to be joined.

### Stripped Swift metadata

On ARM64 Mach-O, set `pdqe.lang=swift` and inspect `icj` alongside `pdq`.
Recent radare2 builds follow direct and indirect type descriptors in
`__swift5_types` and expose the following layout information.

| Evidence | Meaning |
|---|---|
| `fields[].offset` | Byte offset in a fixed struct. Zero is a known offset. A missing key leaves the position unknown. |
| `methods[].swiftSlot` | Word index from the class metadata address point. A load at `0x50` selects slot 10 on ARM64. |
| `methods[].swiftRelativeSlot` | Word index from the start of the declaring class's own members. The runtime supplies this base when a superclass is resilient. Index zero is valid. |
| `methods[].swiftOverride` | Class that originally declared the overridden slot. The enclosing class supplies this implementation. |

For local protocols, r2dq joins the requirement records to the witness
table and checks the pointer back to the conformance. Slot zero holds
that pointer. All requirements count toward the slot number, including
associated types. A stripped getter can produce output like this.

```swift
// Witness for Cases.Packet : Cases.Score [slot 1, instance getter]
func func_100000b8c(_ value: Cases.Packet) -> Int {
    return value.count
}
```

The field name comes from a unique struct layout and a matching integer
load from `x20`. The requirement name may still be unknown. Shared
implementations keep their aliases. A conditional conformance alone
cannot establish a concrete signature.

For imported protocols, r2dq matches `__swift5_assocty` records by type
descriptor, protocol and associated name. This distinguishes, for example,
`Collection.Index` from `IteratorProtocol.Element`. When the implementation
copies an optional integer field into the result at `x8`, both the payload
and its tag must reach the right offsets. A verified copy can become

```swift
// Witness for Cases.Stream : Swift.IteratorProtocol.next
func func_100000fa8(_ value: Cases.Stream) -> Int16? {
    return value.item
}
```

This case requires the entire body to be a copy. An iterator that updates
its state keeps that logic. Array and optional String copies also require
the matching retain call. Nested generic types and conflicting substitutions
remain unresolved.

When Swift symbols identify the receiver and method, a single-call
wrapper can become `obj.value(n)`. This preserves subclass dispatch.
For a relative slot, the wrapper must add the offset loaded from that
class's metadata bounds before reading the method pointer. A stripped
method can retain a label such as `Vtable Cases.Child[relative 1] overrides
Cases.Base` even when its source name is unavailable.
An override that branches directly to its immediate superclass can
become `super.value(n &+ 1)`. These forms currently cover 64-bit integer
arguments and results. Missing types, conflicting slots and incomplete
register transfers leave the lower-level call or branch visible.

### Swift switches

With `pdqe.lang=swift`, r2dq follows the control-flow graph from each
known case and default. Cases that share an entry use a single label
list such as `case 0, 3:`.
When only some cases reach a block, its calls and stores can appear in
each of those cases. A shared continuation runs once after the switch.
Inside a loop, `break loop_1000` exits the loop starting at address
`0x1000`. A plain `break` in a case ends just that switch.

On ARM64, r2dq checks byte and signed 32-bit offset tables against the
index bounds, address calculation and branch destinations. It can also
recover sparse switches from signed comparisons of one unchanged 64-bit
register when all unmatched values reach the same default.

For a plain enum parameter, a qualified Swift symbol and a unique case
layout can turn a numeric dispatch or a tree of comparisons into named
cases. Tags follow declaration order even when the source assigns different
raw values. For example, the [synthetic dispatch tests](test/bin/roundtrip/dispatch)
group `.start` and `.mirror` at tags 0 and 3 with raw values 31 and 24.
This recovery covers a single plain enum with 3 to 64 cases in a free
function whose other parameters are 64-bit integers.

For associated values, r2dq checks the Swift field records and follows
the tag and payload registers separately on each path. A failed `where`
guard tries the next pattern for that case. The [payload examples](test/bin/roundtrip/payload)
exercise `if case`, labeled fields, tuples, nested patterns, `Int?` and
conditional selects. Run `make test-roundtrip ROUNDTRIP=swift` on Apple
silicon to compare the results and ordered calls at `-Onone` and `-O`.

This pass handles free functions taking one enum or optional and returning
`Int`. It supports up to three direct `Int` payload words, one level of
two-way nesting, and arms that return a value or tail-call a known helper.
A label around a tuple preserves its grouping.
Without that label, one tuple and multiple associated values can have
identical metadata. r2dq prints separate bindings, which can produce a
Swift compiler warning for a single tuple.

When several empty cases share a tag, the unused payload can distinguish
them. r2dq follows comparisons of those words or checks the index and
bounds of a read-only result table. If the second discriminator is missing,
look for `unknown Swift empty-case discriminator` in the output.

The [recursive examples](test/bin/roundtrip/recursive) cover both a fully
indirect enum and an enum with an inline `Int` leaf. r2dq checks the type
records, tag extraction and box offsets together. A child passed in two
registers needs its own payload word and tag byte. Each child call runs
once in machine order, even when a subtraction uses the results in reverse.
A loop that accumulates a wrapping product can become a recursive `&*`
expression. Recompiling that expression without optimization can use more
stack on deep trees.

This recovery covers two to four cases with an `Int`, a child of the same
enum type, two children, or an `Int` and a child. Incomplete projections,
conflicting layouts and unsupported effects keep the original control flow.

For [string switches](test/bin/roundtrip/strings), r2dq can follow a
read-only array of `StaticString` values through `_findStringSwitchCase`.
It checks the unsigned index bound before reading an integer result table
or naming a plain enum case. A recovered `init?(rawValue:)` returns `nil`
only when the miss selects the optional's spare tag. If the result cannot
be verified, look for `incomplete Swift string dispatch` in `pdqj`.

Swift can also compare both words of a string and call its Unicode equality
helper when either word differs. r2dq checks both paths against the same
literal. A leading hash check remains visible, including the result for a
different bucket. Two keys in the same bucket still need an equality test.

These patterns cover optimized ARM64 functions taking one `String` and
returning an `Int` or an optional plain enum, plus verified raw-value
initializers. They require Swift symbols and a complete instruction sequence.
The current limits are 64 table entries or 32 equality tests and 512
instructions per function.

An unresolved dispatch can coexist with recovered switches in the same
function. If the default is missing or the case targets disagree with
the graph, look for `__reflow_control_indirect_jump` and its target labels.

### Objective-C calls in Swift

On ARM64, `pdqe.lang=swift` and `pdqe.lang=objc` share message recovery.
For a stripped Mach-O file, use a radare2 build that names
`__objc_stubs` entries as `objc_msgSend$<selector>`. The stub supplies
the selector in `x1`. A classic send loads it from a selector reference.

When local compact method lists agree on a type encoding, r2dq tracks
the receiver in `x0`, integer and pointer arguments from `x2`, and
floating-point arguments from `s0` or `d0`. For example, the same send
can appear in either language.

```swift
receiver.blend(7, scale: 2.5, with: arg1, weight: 1.25)
```

```objc
[receiver blend:7 scale:2.5 with:arg1 weight:1.25f]
```

For `objc_msgSendSuper2`, r2dq checks the stack record against the
enclosing method's receiver and class. A Swift metadata accessor must
identify that class uniquely. An unverified record, a conflicting encoding
or an incomplete argument list leaves the runtime call visible. Without
a local encoding, ordinary sends still use selector arity and the available
register values. That alone cannot establish a floating-point signature.

The Swift renderer also recognizes a narrow form of `@objc` wrapper that
retains the receiver, calls a named Swift instance method and releases
the same receiver. It checks the argument moves, `x20` and the return
register before emitting a separate `objc_` function. These wrappers
currently support 64-bit integers and `Double`. Aggregate and stack
arguments, indirect metadata accessors and general bridging conversions
remain outside this recovery.

On Apple silicon, run `make && make -C test swift-objc-runtime` to check
[synthetic calls and wrappers](test/scripts/check-swift-objc.ts).

### Reading incomplete output

`pdq` reports unresolved transfers, unknown values and unknown effects with
their addresses. `pdqj` puts these messages in an optional `diagnostics` array.
With `pdqe.lang=json`, look for `root.diagnostics` on the function.

Swift output uses `fatalError("trap 7")` for a breakpoint with code 7.
The code alone cannot identify the failed precondition. A proven checked
Swift operation can express the same failure directly.

When a branch cannot be structured, Swift pseudocode uses `__reflow_branch`
and `__reflow_label`. An indirect jump can list known destinations.
`__reflow_unknown_value` marks a missing input, such as a branch predicate.
`__reflow_unknown_effect` marks an instruction whose effects could not be
recovered. Check these sites against the disassembly before recompiling.

### Amiga Hunk binaries

Run radare2's Workbench script after analysis to identify library bases,
register arguments and calls through A6. With a sibling radare2 checkout and
its test binaries, build r2dq with `make` and run

```sh
r2 -N -e bin.relocs.apply=true -A -i ../radare2/scripts/workbench.r2.js \
  -i r2dq.r2.js -qc 'pdq @ main' ../radare2/test/bins/amiga/amigaterm_020
```

The same command works with `amigaterm_kick13`. Both examples recover
`IntuitionBase = OpenLibrary("intuition.library", 1);` and the two
`OpenDevice` calls for `serial.device`. Local functions without names keep
their address labels. Run `deno run --allow-run test/scripts/check-amiga.ts`
to check both variants, including a rebased image.

### Recompile a small C program

Set `pdqe.recompile=true` to get plain C with standard headers, casts and
recovered struct definitions. The extra pass uses available type and register
information to recover stack addresses, byte-copy sources, variadic arguments
and loop comparisons. These choices can be wrong when the input lacks type
information. The option defaults to off. Switching it
off restores the normal output with your existing `includes` and `casts` settings.

Run `make test-roundtrip` to build the plugin and check the
[roundtrip suite](test/README.md#recompilation-roundtrips). To try one example from the
repository root after building the plugin, run

```sh
r2 -NN -e scr.color=0 -e bin.relocs.apply=true -i ./r2dq.r2.js \
  -qc 'aaa;pdqe.recompile=true > /dev/null;pdq main' \
  test/bin/hello-world/hello-linux-x64 > hello.c
cc -std=c11 -Wall -Werror hello.c -o hello
./hello
```

For a program with local helper functions, list the helpers before their
callers with `pdql` in recompilation mode. For example, use
`pdql sym.fib main` for a Linux binary with a recursive `fib` function.
The C renderer also emits definitions for simple structs when radare2 has
their field layouts, for example from debug information. Each definition
appears once, before the first function that needs it. Other binaries may
need declarations, globals or libraries that the decompiler does not recover.

For C++ and Swift, set `pdqe.lang=cpp` or `pdqe.lang=swift` before using
`pdqe.recompile=true`. C++ methods still need a matching class declaration.
Swift output uses local names for functions in the same module and calls
the recovered program entry point with Swift's command-line arguments.

For Go binaries, run `aaa` and `i:go apply`, set `pdqe.lang=go` and
`pdqe.recompile=true`, then use `pdq main.main` or list functions from one
package with `pdql`. Run `make test-roundtrip ROUNDTRIP=go` for the
[Go tests](doc/go.md#reproducible-checks).

## Documentation

- [Architecture diagrams](doc/architecture.md) - plugin entry points, input
  architectures, analysis passes, script hooks and output renderers
- [doc/cplusplus.md](doc/cplusplus.md) - C++ method recovery, exceptions,
  templates, streams and round-trip tests
- [doc/firmware.md](doc/firmware.md) - STM8 firmware lifting and SVD device
  register names, volatile accesses and field masks
- [doc/scripting.md](doc/scripting.md) - public TypeScript API, hooks and custom
  renderers
- [examples/scripts](examples/scripts) - runnable detection, rewrite and JSON
  report examples
- [doc/go.md](doc/go.md) - Go renderer, native ABI recovery, and compiler round
  trips
- [Go roadmap](doc/roadmap/go.md) and [Rust roadmap](doc/roadmap/rust.go) -
  current round trips, remaining language features and verification steps
- [doc/kotlin.md](doc/kotlin.md) - Dalvik lifting and the Kotlin renderer
- [doc/structured-output.md](doc/structured-output.md) - JSON and S-expression
  AST schema
- [doc/esil.md](doc/esil.md) - how esil works with examples
- [doc/esil-examples.md](doc/esil-examples.md) - 1:1 asm:esil:C code
- [doc/esil-parser.md](doc/esil-parser.md) - details about the ESIL parser
  implementation
- [ESIL roadmap](doc/roadmap/esil.md) - AMD microcode examples, lifting gaps
  and checks against radare2
- [doc/esil-parser-improvements.md](doc/esil-parser-improvements.md) - summary
  of recent parser enhancements
