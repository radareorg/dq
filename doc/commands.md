# Commands and settings

Start with an analyzed function. Run `af` at the current address or `aaa`
to analyze the binary. r2dq uses the functions and types already in the
session. It does not start radare2 analysis or type inference automatically.

## Select functions and inspect the output

Omit `[target]` to use the current function. Run `pdq?` for help.

| Command | Result |
| --- | --- |
| `pdq [target]` | Decompiled source in the selected language. |
| `pdqa [target]` | Assembly and source side by side. |
| `pdqo [target]` | Source with instruction addresses where available. |
| `pdqc [target]` | Source with includes or imports for this invocation. |
| `pdql [targets]` | Selected functions in order, or all analyzed functions if omitted. |
| `pdqj [target]` | JSON with the name, address, rendered code and any diagnostics. |
| `pdq* [target]` | [Analysis commands for replay](analysis-export.md) without applying them. |
| `pdq** [target]` | Preview of missing analysis facts and conflicts. |
| `pdq. script.js` | Run a [script](scripting.md) on the current function. |
| `pdqv?` | Help for [verification and SMT queries](contracts.md#run-inside-radare2). |
| `pdq-v` | Print the r2dq version embedded in the loaded plugin. |

Use `pdqa main` to see which instructions contributed to each statement.
Instructions absorbed by decompilation remain visible on assembly-only rows.
C-family renderers with source locations align statements with their original
addresses. Other source renderers show independent columns. JSON and
S-expressions stay machine-readable. If you previously used `pdqa` for all
functions, use `pdql` now.

Pass space-separated addresses, flags or compact r2 numeric expressions to
decompile a selection in one invocation.

```text
pdql 0x1000 0x2000 0x3000
pdql main sym.helper
```

The list is resolved before decompilation, preserves your order and emits each
function once. Addresses inside a function select that whole function. Bare
`pdql` still decompiles every discovered function. Selected functions share
metadata reads. The decompiler analyzes each body independently.

## Settings

Run `pdqe` to list settings. Use dot syntax to inspect or change a value.

```text
pdqe.lang
pdqe.lang=?
pdqe.lang=swift
pdq main
```

### Output languages

| `pdqe.lang` | Output |
| --- | --- |
| `c` | C (default). |
| `cpp`, `objc`, `vala` | [C++](cplusplus.md), [Objective-C messages](swift.md#objective-c-calls-in-swift) or [Vala](vala.md). |
| `swift` | [Swift](swift.md), including supported ARM64 values, errors and switches. |
| `go` | [Go](go.md). Run `i:go apply` after analysis to install native Go symbols. |
| `rust` | Rust, including supported `print!` and `println!` calls. |
| `java`, `kotlin` | Java or [Kotlin](kotlin.md) with recovery of kotlinc idioms. |
| `csharp`, `dart`, `js`, `python` | C#, Dart, JavaScript or Python. |
| `ts`, `typescript` | TypeScript with recovered parameter, return and local types. |
| `json`, `sexp` | [Abstract syntax tree](structured-output.md) as JSON or Scheme-readable S-expressions. Use `pdq` to read it directly. |

Use `pdqe.lang=ts` for JavaScript syntax with type annotations. For example,
`int main(int argc, char **argv)` becomes
`function main(argc: number, argv: string[]): number`. TypeScript infers
temporary types when only the register width is known. Dynamic VM values
use `any` and unrecognized types use `unknown`. Native calls and memory
helpers such as `addressOf`, `load` and `store` may need declarations before
the output can be type-checked. As in JavaScript output, integer operations
use `number`, which can lose precision for large 64-bit values.

Hermes bytecode distinguishes `0`, `null` and `undefined`. TypeScript output
can show their union as `number | null | undefined`. A strict check such as
`x === null` selects only the null case. In JavaScript, `x == null` also
matches `undefined`. Other output languages use their own null spelling
and the pseudocode marker `__reflow_undefined` for JavaScript undefined.

### Analysis and export

Ordinary decompilation is read-only by default. Use `pdq** main` to preview
changes. Set `pdqe.export=safe` and decompile again to fill gaps without
replacing existing annotations. Restore `pdqe.export=false` to stop writing.
See [analysis export](analysis-export.md) for `preview`, `force` (also
`true`) and `pdqe.export.analysis=true`.

Use [external facts](facts.md) to supply entry register hints or annotate
a function with debugger, r2frida and trace samples. For firmware,
[load an SVD](firmware.md#cmsis-svd-input) to name device registers.

| Setting | Effect |
| --- | --- |
| `pdqe.deadcode=false` | Preserve dead stores and counters. |
| `pdqe.elide.arc=false` | Preserve ARC and exclusivity calls. |
| `pdqe.lift.callables=false` | Keep native code and context arguments. |
| `pdqe.trycatch=false` | Disable exception region recovery. |
| `pdqe.syscalls=false` | Disable [inline system call recovery](syscalls.md). |
| `pdqe.recompile=true` | [Prepare C, C++, Swift, Go, Java or Kotlin for recompilation](recompile.md). |

Other keys include `debug`, `passes`, `humanize`, `analysis.reachingdefs`,
`analysis.loops`, `analysis.facts` and `output.format`. Use `pdqe.key=?` to
see the known values for a setting.

`lift.callables` defaults to true. It controls recovery of [native callable ABIs](callable-abis.md)
and removal of proved hidden context arguments. Disabling it preserves the
original indirect target and machine arguments. Existing expression callees and
JavaScript receiver binding remain active in either mode.

### Inlining calls

Call inlining is disabled by default. Mark an analyzed callee with
`afia+ inline @ child`, then use `pdqe.inline=true` and `pdq @ caller`. Clear
the mark with `afia- inline @ child`, or disable expansion with
`pdqe.inline=false`. The attribute is read from radare2's function metadata, so
this requires a radare2 version that exposes the [inline attribute](function-attributes.md)
through `afia`.

Expanded calls capture each argument once and give parameters, locals and labels
distinct names at each call site. Callee returns continue in the caller. `pdqo`
and `pdqa` retain callee instruction addresses. Recursive and indirect calls,
missing bodies, incomplete lifting, unbound register inputs and
unbound/mismatched arguments remain calls. Expansion is bounded to 16 active
functions and 128 call sites per function. Calls in loop headers,
short-circuit/conditional expressions and expressions whose evaluation order
cannot safely be preserved also remain calls. Early returns use exit labels in
C, C++ and Objective-C. Other source renderers only expand callees with a single
final return. Exception regions are not expanded.

### Gotos and shared returns

`pdqe.gotos=auto` eliminates local jumps for Swift, Python, JavaScript, TypeScript, Java,
Kotlin, Dart, Rust and Vala. Other renderers keep their usual output. Set
`pdqe.gotos=false` to request the same pass for any renderer, including C.
Set `pdqe.gotos=true` to inspect the jumps left by normal structuring.
The pass prefers conditions, loops and scoped exits. More complex regions can
use a local `flowState` variable. Unknown destinations and transfers that
cannot safely be rewritten stay visible.

Set `pdqe.inline.gotos=1` to duplicate at most one simple statement from a
goto destination ending in `return`. The default is 5. Use 0 to disable this.
Hermes defaults to 16 because one JavaScript expression typically expands
to several bytecode register assignments. An explicit setting takes precedence.

### Casts, highlighting and headers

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

## Reading incomplete output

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

An unresolved non-void return uses the same `__reflow_unknown_value` marker.
For example, a bare machine return with no known producer can render as
`return __reflow_unknown_value("undefined return value", 4096);`. The number
identifies the instruction address. The marker is pseudocode and has no
runtime implementation. A zero test of a subregister can leave the upper
bits of the result unknown. The marker reports which bits were tested.
A known void return remains `return;`, and a proven zero remains `return 0;`.

Structural JSON and S-expressions retain the `unknown-value` call kind and
`unknown-return-value` provenance. JavaScript and TypeScript preserve
the same marker for missing evidence. TypeScript uses `unknown` for that
result. An explicit JavaScript `undefined` remains a distinct literal.
