# Decompiler script examples

Build the plugin from the repository root with `make`, then:

```sh
make -C examples/scripts       # display all three examples
make -C examples/scripts check # type-check scripts and verify output contracts
```

- [Termination detection](detect-termination.md): typed visitor plus
  default-renderer wrapping.
- [Rotate recovery](recover-rotate.md): a guarded custom AST transformation.
- [Call report](call-report.md): a JSON renderer.

Each example is a standalone JavaScript file. Type declarations reference the
public API, and `make test` checks them as well as running their integration
contracts. The existing cross-architecture fixtures need no compilation. Only
the new rotate source is compiled into `test/.build` by the regular harness.

To use a script interactively, load `reflow.r2.js`, seek to a function, and run
`pdq. examples/scripts/<name>.js`. See
[the API contract](../../doc/scripting.md) for hooks, mutation boundaries,
renderers and export behavior.
