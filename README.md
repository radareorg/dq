# R~FLOW~~~~

The ESIL-based decompiler for radare2

**NOTE** this is currently an experimental plugin, consider it broken and
unusable unless you care about contributing or having fun.

Recent improvements have been made to the ESIL parser, enhancing memory
reference handling and control flow operations.

--pancake

## Installation

To compile this plugin you need r2frida-compile (`r2pm -ci r2frida`). Then you
can just build it and run the `user-install` target like this:

```bash
$ make
$ make user-install
```

Note that you need frida-compile or r2frida-compile to build the final `.r2.js`
script.

## Usage

When installed, the plugin provides the `pdq` command:

```bash
[0x00000000]> pdq?
pdq             # decompile the current function
pdqa [target]   # show assembly and decompiled code side by side
pdql [targets]  # decompile selected functions, or all if omitted
pdqc            # decompile with C helpers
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

Decompiler settings live under `pdqe` and use dot syntax exclusively:

```bash
pdqe                 # list all settings
pdqe.lang            # show the current output language
pdqe.lang=objc       # render Objective-C message syntax over the C backend
pdqe.lang=swift      # set the output language
pdqe.lang=rust       # render Rust and recover supported print!/println! calls
pdqe.lang=go         # render Go; use a:gopclntab apply for native Go symbols
pdqe.lang=java       # render DEX methods as Java source
pdqe.lang=kotlin     # render DEX methods as Kotlin source (recovers kotlinc idioms)
pdqe.lang=json       # export the structural AST as JSON (distinct from pdqj)
pdqe.lang=sexp       # export the structural AST as Scheme-readable S-expressions
pdqe.lang=?          # list valid output languages
pdqe.color=false     # disable syntax highlighting (enabled by default)
pdqe.casts=false     # hide scalar casts in C output (enabled by default)
pdqe.deadcode=false  # preserve dead stores and counters
pdqe.elide.arc=false # preserve ARC and exclusivity calls
pdqe.inline.gotos=1  # inline goto tails containing at most one statement
pdqe.lift.callables=false # keep native code/context call ABI arguments
```

Available keys include `debug`, `lang`, `color`, `casts`, `passes`, `humanize`,
`deadcode`, `elide.arc`, `inline.gotos`, `lift.callables`,
`analysis.reachingdefs`, `analysis.loops`, `export`, and `output.format`.
`inline.gotos` is the maximum number of simple statements duplicated from a goto
destination ending in `return` (default 5; use 0 to disable). Hermes uses a
default of 16 because one JavaScript expression typically expands to several
bytecode register assignments; an explicitly set value is always used as-is.

`casts` defaults to true. Set `pdqe.casts=false` for a compact C view without
scalar conversion casts. Memory access types and arithmetic helper bodies remain
explicit. This changes rendering only: the IR retains widths and signedness.
Keep casts enabled when compiling recovered C, since hiding them can change C
integer promotion and overflow behavior.

`color` defaults to true and applies radare2's `~:))` syntax highlighting to
text output when `scr.color` is enabled. JSON output (`pdqj`) stays uncolored.

`lift.callables` defaults to true. It controls recovery of native callable ABIs
and removal of proved hidden context arguments. Disabling it preserves the
original indirect target and machine arguments. Existing expression callees and
JavaScript receiver binding remain active in either mode.

## Documentation

- [doc/firmware.md](doc/firmware.md) - STM8 firmware lifting and SVD device
  register names, volatile accesses and field masks
- [doc/scripting.md](doc/scripting.md) - public TypeScript API, hooks and custom
  renderers
- [examples/scripts](examples/scripts) - runnable detection, rewrite and JSON
  report examples
- [doc/go.md](doc/go.md) - Go renderer, native ABI recovery, and compiler round
  trips
- [doc/kotlin.md](doc/kotlin.md) - Dalvik lifting and the Kotlin renderer
- [doc/structured-output.md](doc/structured-output.md) - JSON and S-expression
  AST schema
- [doc/esil.md](doc/esil.md) - how esil works with examples
- [doc/esil-examples.md](doc/esil-examples.md) - 1:1 asm:esil:C code
- [doc/esil-parser.md](doc/esil-parser.md) - details about the ESIL parser
  implementation
- [doc/esil-parser-improvements.md](doc/esil-parser-improvements.md) - summary
  of recent parser enhancements
