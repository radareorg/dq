# Decompiler scripts and TypeScript API

Build r2dq with `make` and the TypeScript examples with
`make -C examples/scripts build`, select a function in radare2, then run:

```text
s main
pdq. examples/scripts/detect-termination.js
```

`pdq.` loads a JavaScript file directly through `r2.fload`, registers its
extensions, and decompiles the current function once. Paths with spaces work;
JSON-quoted paths are also accepted. Each invocation gets fresh registrations.
An ordinary `pdq` afterward uses the built-in pipeline. Bare `pdq.` retains its
previous meaning of decompiling the current function.

See [script arguments](#script-arguments), [AST queries](#query-the-ast) and
[stateful batch scripts](#stateful-batch-scripts) for parameterized reports
over one or more functions.

Scripts receive a `pdq` parameter with API `version: 1`. They run synchronously
inside the existing JavaScript VM. No npm installation or rebuilding r2dq is
needed when editing a script. TypeScript scripts must first be compiled to
ordinary JavaScript; runtime `import`/`export` declarations are not supported by
this function-style loader.

## Compile a TypeScript script

From the repository root:

```sh
make -C examples/scripts build
```

Or compile a single example directly:

```sh
cd examples/scripts
r2pm -r r2frida-compile -B iife -S -T full -o call-report.js call-report.ts
```

`-B iife` is required: the compiler's default ESM bundle is incompatible with
`pdq.`. `-S` omits source maps; `-T full` keeps type checking enabled. Add `-c`
for compression. Use a recent `r2frida-compile` whose help lists `-B`. The local
`tsconfig.json` extends the project's settings with a root that includes the
examples and the API types. When compiling from another directory, pass
`-r examples/scripts` and an entry point relative to that project root.

Scripts import only types from the engine:

```ts
import type { ScriptAPI } from "../../src/api/index.ts";
declare const pdq: ScriptAPI;

pdq.on("beforeRender", ({ ast }) => {
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      if (call.func === "exit") call.annotation = "terminates the process";
    },
  });
});
```

The type import and declaration disappear during compilation. Obtain runtime
constructors from the injected `pdq.ast` and `pdq.ir`; bundling separate engine
classes would break the identity checks used by visitors and renderers. You can
bundle your own helper modules with normal imports.

## Hooks

```js
pdq.on("beforeRender", ({ ast }) => {
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      if (call.func === "exit") call.annotation = "terminates the process";
    },
  });
});
```

| Hook           | State                                                           | Supported modifications                                                              |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `ir`           | Lifted IR, before configured passes and data-flow analysis      | Instructions and CFG; keep edges and block ownership consistent                      |
| `ast`          | Structured AST, before type propagation                         | Structural rewrites, signatures, declarations                                        |
| `beforeRender` | Typed AST after language preparation, including Kotlin recovery | Final inspections and presentation edits that preserve recovered type/semantic facts |

Callbacks execute in registration order. Every context supplies `ir`, `r2` (the
metadata client), and the canonical source `language`. AST hooks also get `ast`,
`snapshots`, and `loops`. Analyses describe the IR used for structuring: treat
IR and analysis results as read-only during AST hooks. They are not recomputed
after arbitrary mutations. Use the earlier hook when changing semantics or
types; there is no automatic invalidation or repeated typing.

Some Swift, Go and Rust recovery relies on the IR and AST as lifted, so it is
skipped when an `ir` or `ast` hook may have rewritten them. A callback that only
inspects should say so, and recovery then stays enabled:

```js
pdq.on("ast", ({ ast }) => count(ast), { readOnly: true });
```

One `ir` or `ast` callback without `readOnly: true` makes the whole script count
as rewriting. `beforeRender` callbacks run after that recovery and never disable
it. Programs using the API set `readOnly: true` on their hooks object for the
same effect. The engine does not check the declaration: a callback that declares
`readOnly` and still modifies the IR or AST can produce wrong output.

`pdq.ast` exposes the actual AST constructors plus `walkAst`, `visitAst`,
`rewriteExpressions`, `cloneAst`, statement-list helpers and other structural
queries. `accept(visitor)` dispatches a single node; `visitAst` traverses
children as well. Expression rewriting is post-order and must return an
expression. Use engine constructors rather than plain objects: internals rely on
`instanceof`. Preserve address ranges and relevant metadata when replacing
nodes, and preserve the evaluation count of effectful expressions.

`pdq.ir` supplies IR constructors, operators, `walkIR` and `instructionExprs`.
`pdq.passes` contains the built-in constant propagation, memory lifting and
dead-code passes. `pdq.ArchModel` and `pdq.EsilParser` support custom IR passes.
The raw host API is available as `pdq.r2`; context `r2` is the higher-level
`Radare2Client`. Scripts run with the same access as other radare2 JavaScript.

Inside a script, `r2` and `pdq.r2` are the same tracked host. Each command sent
through it refreshes the decompiler's cached metadata, so a later read sees a
rename or a new type. A hook that sends no command keeps the cache, and adds no
radare2 queries. `globalThis.r2` bypasses the tracking: after editing metadata
through it, call `invalidateMetadata()` on the context `r2`.

Programs using the API refresh the same way through `Radare2Client.cmd`. The
engine also refreshes after each of their hooks, because a hook may hold another
host handle. Set `reportsHostEdits: true` on a hooks object that refreshes the
metadata itself to skip that.

## Rendering and effects

```js
pdq.setRenderer(({ ast, renderDefault }) => ({
  code: `/* inspected ${ast.name} */\n${renderDefault()}`,
  format: "source",
}));
```

A renderer receives the final context plus `renderDefault()`. Return a string
for plain text, or `{code, format}` with `source`, `text` or `json`. Text and
JSON reports bypass source coloring, decoration and inline coverage warnings.
The programmatic result retains coverage warnings in `diagnostics`. Select only
one renderer per invocation. Rendering should not modify the prepared AST.

`renderDefault()` uses the session's `pdqe.includes` setting. Pass
`renderDefault({ includes: true })` to request the selected language's header
or `renderDefault({ includes: false })` to omit it for that call.

Scripts do not automatically export names, types or comments back to radare2.
Set `pdq.exportMetadata = true` explicitly when that is desired. Ordinary `pdq`
retains its `pdqe.export` behavior. Explicit host commands and console output
issued by scripts take effect immediately; failing a hook cannot undo those.

With `pdqe.export.analysis=true` and `pdq.exportMetadata = true`, the
[analysis exporter](analysis-export.md) also considers instruction hints,
variable references and typed memory supplied by the IR hook.

Register hooks and the renderer during setup. Async/generator callbacks,
returned promises and recursive `pdq` commands are rejected. Configure `pdqe`
options before starting the script. A failed extension stops the current
pipeline and reports its filename, phase and function address. Its registrations
do not affect later commands.

## Public TypeScript entry point

Programmatic consumers import engine facilities from `src/api/index.ts`. Loaded
scripts use type-only imports as shown above. Plain JavaScript scripts can use
this declaration for editor completion and type checking:

```js
/// <reference path="../../src/api/global.d.ts" />
```

The declaration describes the injected parameter, including typed hook contexts
and visitors. `Decompiler.decompileAt(address, hooks?)`,
`decompileMany(addresses, hooks?)`, `decompileAll(hooks?)` and
`decompileFunction(ir, client, language?, hooks?)` return IR, analysis results,
AST, diagnostics and a prepared renderer without emitting source or exporting
metadata. The caller renders through `result.renderer` and chooses whether to
print or export. Sessions are synchronous and share the existing
configuration/type environment; run them sequentially. Metadata reads may
trigger radare2 analysis as with ordinary decompilation.

For language headers, import `SourceRenderer` from the same API and render
the prepared result. Reuse the instance for a sequence of functions to avoid
repeating identical headers.

```ts
const output = new SourceRenderer({ includes: true });
const { code } = output.render(result.renderer, result.ast);
```

`decompileMany` and `decompileAll` return iterators that lift and decompile one
function at a time. A selection preserves address order and de-duplicates by
function entry; an empty address list yields nothing. All requested addresses
are checked before the first result is produced. They share one client and
function enumeration, while each function keeps its own IR and local analyses.

No hooks means no extension tree walks or copies. Only registered callbacks pay
for their requested traversals; objects are not serialized between stages.

## Script arguments

Pass arguments after a separate `--` token. For example,

~~~text
pdq. examples/scripts/match-call-argument.js -- X 7
pdq. "my scripts/report.js" -- "two words" "" --verbose
~~~

`pdq.args` is a frozen array of strings, empty by default. The second
example supplies three values, including an empty string. Double-quoted
words use JSON escapes. Quote a path containing a standalone double dash.
Radare2 interprets its own command modifiers first.

## Query the AST

```js
pdq.setRenderer(({ ast }) =>
  JSON.stringify(pdq.query.calls(ast, pdq.args[0]).map(call => call.addrRange[0]))
);
```

Each query takes a node or list of nodes and returns an array of the original
nodes in preorder, including a matching root. Each call walks the subtree once.
The TypeScript entry point exports the same helpers as `query`.

| Query | Matches |
| --- | --- |
| `calls(root, name?)` | All calls, or only direct calls with that exact name |
| `constants(root, value?)` | Numeric and string constants, with strict equality when filtered |
| `nullishLiterals(root, kind?)` | Explicit null or undefined literals, optionally filtered by `"null"` or `"undefined"` |
| `variables(root, name?)` | Variable references, including assignment targets |
| `assignments(root)` | Simple and tuple assignments |
| `memory(root)` | Dereferences, array accesses and member accesses in the AST |
| `loops(root)` | Structured loops |
| `returns(root)` | Return statements |

Use `pdq.ast.kindNames(pdq.ast.valueKinds(expr))` to inspect the possible
values of an expression after type propagation. The result distinguishes
`zero`, `null`, `undefined`, `unknown` (insufficient type evidence) and
`missing` (an unresolved value).

These queries describe source syntax. For machine loads and stores, inspect
the IR before memory lifting.

## Stateful batch scripts

```text
pdql. examples/scripts/call-summary.js main entry0 -- exit
pdql. examples/scripts/call-summary.js
```

The first command counts direct calls to `exit` across two functions. The
second counts all recovered calls across all analyzed functions. Quote script
paths containing spaces. Targets come before `--` and follow the same order
and deduplication rules as `pdql`. Only words after `--` enter `pdq.args`.

Each command loads the script once. Hooks run for each function and share
local variables until the command ends. Ordinary scripts produce output for
each function. Use `setSummary` instead of `setRenderer` to print a single
plain string (including serialized JSON) after successful completion.

```js
let calls = 0;
pdq.on("beforeRender", ({ ast }) => {
  calls += pdq.query.calls(ast, pdq.args[0]).length;
});
pdq.setSummary(({ count }) => JSON.stringify({ functions: count, calls }));
```

A summary also works with `pdq.` for one function. A failing hook stops the
batch and skips the summary. Earlier explicit output and metadata writes
remain in effect. Retain only the facts needed for the report so completed
trees can be released. Using radare2's `@@` instead starts a fresh session
at each address.
