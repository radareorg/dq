# Decompiler script examples

Build the plugin from the repository root with `make`, then:

```sh
make -C examples/scripts build # compile TypeScript to JavaScript for pdq.
make -C examples/scripts       # display all examples
make -C examples/scripts check # type-check scripts and verify output contracts
```

- [Termination detection](detect-termination.md): typed visitor plus
  default-renderer wrapping.
- [Rotate recovery](recover-rotate.md): a guarded custom AST transformation.
- [Call report](call-report.md): a JSON renderer.
- [Zero-divisor detection](detect-zero-division.md): IR visitor plus existing
  register snapshots.
- [Second-argument matching](match-call-argument.md): find `X(anything, 7)` with
  an editable function/value query.

Each example is authored in TypeScript, with a type-only import from the public
API. The Makefile compiles the scripts using `r2frida-compile` through `r2pm`,
keeping the generated `.js` files out of git. `make test` builds them and checks
their integration contracts. The existing cross-architecture fixtures need no
compilation. The rotate and detection sources are compiled into `test/.build` by
the regular harness.

To compile one script from the repository root:

```sh
r2pm -r r2frida-compile -r examples/scripts -B iife -S -T full \
  -o examples/scripts/call-report.js call-report.ts
```

The compiler's `-r` selects the project root for the entry point and
`tsconfig.json`; the relative output path uses the working directory. From the
examples directory, the command is shorter:

```sh
cd examples/scripts
r2pm -r r2frida-compile -B iife -S -T full -o call-report.js call-report.ts
```

`-B iife` creates a plain executable bundle compatible with `pdq.`. `-S` omits
source maps and `-T full` enables type checking. Add `-c` for compression. Use a
compiler whose `-h` lists `-B`; the default ESM bundle cannot be loaded by
`pdq.`. `R2FRIDA_COMPILE` can override the compiler command in the Makefile.

To use a script interactively, load `reflow.r2.js`, seek to a function, and run
`pdq. examples/scripts/<name>.js`. See
[the API contract](../../doc/scripting.md) for hooks, mutation boundaries,
renderers and export behavior.
