# Recompiling recovered code

Use `pdqe.recompile=true` to prepare C, C++, Swift or Go for a compiler.
Check [diagnostics](commands.md#reading-incomplete-output) and review the
source before running it. Only run code from inputs you trust.

## Recompile a small C program

In C mode the renderer adds standard headers, casts and recovered struct
definitions. The extra pass uses available type and register
information to recover stack addresses, byte-copy sources, variadic arguments
and loop comparisons. These choices can be wrong when the input lacks type
information. Use `pdqe.recompile=false` (the default) to restore normal
output with your existing `includes` and `casts` settings.

After [building the plugin](build.md), run this example from the repository root.

```sh
r2 -NN -e scr.color=0 -e bin.relocs.apply=true -i ./r2dq.r2.js \
  -qc 'aaa;pdqe.recompile=true > /dev/null;pdq main' \
  test/bin/hello-world/hello-linux-x64 > hello.c
cc -std=c11 -Wall -Werror hello.c -o hello
./hello
```

The rebuilt program should print `Hello World`. Run `make test-roundtrip`
to build the plugin and run the [round-trip suite](../test/README.md#recompilation-roundtrips).

For a program with local helper functions, list the helpers before their
callers with `pdql` in recompilation mode. For example, use
`pdql sym.fib main` for a Linux binary with a recursive `fib` function.
The C renderer also emits definitions for simple structs when radare2 has
their field layouts, for example from debug information. Each definition
appears once, before the first function that needs it. Other binaries may
need declarations, globals or libraries that the decompiler does not recover.

## C++, Swift and Go

Select the language before setting `pdqe.recompile=true`.

- **[C++](cplusplus.md)** uses `pdqe.lang=cpp`. Methods still need a matching
  class declaration.
- **[Swift](swift.md)** uses `pdqe.lang=swift`. The output uses local names
  for functions in the same module and calls the recovered entry point with
  Swift's command-line arguments.
- For **[Go](go.md)**, run `aaa` and `i:go apply`, then set `pdqe.lang=go`.
  Use `pdq main.main` or list functions from one package with `pdql`.
  Run `make test-roundtrip ROUNDTRIP=go` for the [Go tests](go.md#reproducible-checks).
